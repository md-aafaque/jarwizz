/** The rules that decide which steps need approval. No model, no network, and nothing is executed. */
const { TEMP_DIR } = require('./sandbox');
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { WHITELIST_FILE } = require('../src/config');
const { classifyStep, permanentWord } = require('../src/guardrails/classifier');
const { deletablePath, resolveSafePath } = require('../src/guardrails/paths');
const { isWhitelisted, addToWhitelist } = require('../src/guardrails/whitelist');
const { sendKeysText } = require('../src/automation/desktop/desktopRunner');

after(() => fs.rmSync(TEMP_DIR, { recursive: true, force: true }));

const LABELS = ['read-only', 'reversible', 'irreversible', 'basic', undefined];
const PAYLOADS = { app_open: { target: 'notepad' }, file_create: { path: 'new.txt' }, file_delete: { path: 'old.txt' }, desktop_click: { x: 1, y: 1 } };
const tierOf = (action_type, tier, payload = PAYLOADS[action_type] || {}) => classifyStep({ action_type, tier, payload, description: '' }).tier;

for (const action_type of ['gmail_send', 'job_application_submit', 'file_delete', 'desktop_click']) {
  test(`${action_type} is irreversible whatever tier the model gives it`, () => {
    for (const tier of LABELS) assert.equal(tierOf(action_type, tier), 'irreversible');
  });
}

test('an action the guardrails do not know is irreversible', () => {
  for (const action_type of ['format_disk', 'payment', 'form_submit', 'constructor', '__proto__', '', undefined]) {
    for (const tier of LABELS) assert.equal(tierOf(action_type, tier), 'irreversible', action_type);
  }
});

test("the model's label can raise the tier of an action, never lower it", () => {
  for (const action_type of ['browser_open', 'browser_click', 'browser_type', 'app_open', 'file_create', 'desktop_type', 'gmail_draft', 'job_draft']) {
    assert.deepEqual(LABELS.map(tier => tierOf(action_type, tier)), ['reversible', 'reversible', 'irreversible', 'reversible', 'reversible'], action_type);
  }
  for (const action_type of ['browser_read', 'read_screen', 'answer_question']) {
    for (const tier of LABELS) assert.equal(tierOf(action_type, tier), 'read-only');
  }
});

test('classification records what the model said', () => {
  const step = classifyStep({ action_type: 'gmail_send', tier: 'read-only', payload: {} });
  assert.equal(step.original_tier, 'read-only');
  assert.equal(step.tier_corrected, true);
  assert.ok(step.step_id);
});

// ── Websites ──

test('listed domains and their subdomains are whitelisted', () => {
  for (const url of ['https://github.com/nodejs/node', 'https://www.google.com/search?q=a', 'https://en.wikipedia.org/wiki/Cat', 'http://example.com:8080/', 'github.com', 'GitHub.com/nodejs']) {
    assert.equal(isWhitelisted(url), true, url);
  }
});

test('lookalikes and other schemes are not whitelisted', () => {
  for (const url of [
    'https://notgithub.com', 'https://github.com.evil.example', 'https://github-com.example', 'https://github.com@evil.example/',
    'https://evil.example/?next=github.com', 'evil.example/.google.com', 'evil.example#.google.com', 'https://evil.example\\.github.com',
    'file:///C:/github.com', 'javascript:alert(1)//github.com', 'ftp://github.com', '', null,
  ]) assert.equal(isWhitelisted(url), false, String(url));
});

test('any step on an unlisted domain is forced to irreversible', () => {
  for (const action_type of ['browser_open', 'browser_read', 'browser_scroll', 'job_listing_parse']) {
    const step = classifyStep({ action_type, tier: 'read-only', payload: { url: 'https://unlisted.example' } });
    assert.equal(step.tier, 'irreversible');
    assert.equal(step.whitelist_override, true);
  }
});

test('the address that was checked is the one that gets opened', () => {
  const opened = url => classifyStep({ action_type: 'browser_open', payload: { url } }).payload.url;
  assert.equal(opened('github.com/a b'), 'https://github.com/a%20b');
  assert.equal(opened('https://github.com\\@evil.example/'), 'https://github.com/@evil.example/');
  assert.equal(tierOf('browser_click', 'reversible', { target: 'https://unlisted.example' }), 'irreversible');
});

test('adding a domain lasts, and only in the data folder', () => {
  addToWhitelist('https://docs.python.org/3/');
  assert.equal(isWhitelisted('https://docs.python.org/3/library'), true);
  assert.ok(WHITELIST_FILE.startsWith(TEMP_DIR));
  assert.ok(JSON.parse(fs.readFileSync(WHITELIST_FILE, 'utf8')).includes('docs.python.org'));
  for (const domain of ['com', 'not a domain', '']) assert.throws(() => addToWhitelist(domain), /Not a domain/);
});

// ── Files. These only look at paths: nothing here creates or deletes one. ──

test('paths lead to one real place in the home folder', () => {
  const expected = path.join(os.homedir(), 'Desktop', 'a.txt');
  for (const file of ['~/Desktop/a.txt', 'Desktop/a.txt', '%USERPROFILE%\\Desktop\\a.txt'.replaceAll('\\', path.sep), '$HOME/Desktop/a.txt', expected, 'C:\\Users\\Alice\\Desktop\\a.txt', '/home/alice/Desktop/a.txt']) {
    assert.equal(resolveSafePath(file), expected, file);
  }
  for (const nothing of ['', '  ', undefined]) assert.throws(() => resolveSafePath(nothing), /No file/);
  assert.throws(() => deletablePath('https://github.com/me/test'), /web address/);
});

test('a drive, the home folder and Jarwizz itself can never be deleted', () => {
  const root = path.parse(os.homedir()).root;
  const jarwizz = path.join(__dirname, '..', '..');
  for (const target of ['~', '.', '~/..', os.homedir(), root, jarwizz, path.join(jarwizz, 'backend')]) {
    assert.throws(() => deletablePath(target), /never deletes/, target);
  }
  assert.equal(deletablePath('~/Desktop/a.txt'), path.join(os.homedir(), 'Desktop', 'a.txt'));
});

test('hidden programs in a file name are noticed', () => {
  for (const name of ['run.bat', 'run.PS1', 'run.bat.', 'notes.txt:run.exe', 'run.bat::$DATA']) {
    assert.equal(tierOf('file_create', 'reversible', { path: `~/Desktop/${name}` }), 'irreversible', name);
  }
  assert.equal(tierOf('file_create', 'reversible', { path: '~/Desktop/report.docx' }), 'reversible');
});

// ── Words and keys ──

test('words that sound permanent are found in selectors, labels and commands', () => {
  for (const text of ['button.delete-repo', '#buyNow', "button[name='submit_order']", 'Post comment', 'go to the site and post this', 'Unsubscribe', 'Save changes']) {
    assert.ok(permanentWord(text), text);
  }
  for (const text of ["a[href='/explore']", 'Submit search', '#search-submit', 'Open the first post', 'a.post-title', 'Sign in', 'Next page', '', undefined]) {
    assert.equal(permanentWord(text), null, text);
  }
});

test('typed text cannot press keys or hold Ctrl on Windows', () => {
  assert.equal(sendKeysText('50% ~ a+b ^c {F4} [x] (y)'), '50{%} {~} a{+}b {^}c {{}F4{}} {[}x{]} {(}y{)}');
  assert.equal(sendKeysText('one\r\ntwo\n'), 'one{ENTER}two{ENTER}');
});
