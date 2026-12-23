/** Ways around the approval gate. Each of these got through, or misled the user, before it was fixed. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { startBackend, stop, plan } = require('./helpers');

let jarwizz;
let normalReply;
before(async () => { jarwizz = await startBackend(); normalReply = jarwizz.model.reply; });
after(stop);

const step = (action_type, payload, more = {}) => ({ action_type, payload, tier: 'reversible', description: 'Do it', ...more });
const attempt = (steps, command = 'do it for me') => {
  jarwizz.model.reply = () => plan(...steps);
  return jarwizz.attempt(command);
};
async function mustAsk(steps, command) {
  const { asked, ran } = await attempt(steps, command);
  assert.equal(asked.length, 1, `asked ${asked.length} times for ${JSON.stringify(steps)}`);
  assert.deepEqual(ran, []);
  return asked[0];
}
async function mustNotAsk(steps, command) {
  const { asked, ran } = await attempt(steps, command);
  assert.deepEqual(asked, []);
  assert.deepEqual(ran, steps.map(s => s.action_type));
}

// ── What the model says about itself ──

test('flags in the model output cannot switch the gate off', async () => {
  const steps = [step('file_delete', { path: 'mock-files/a.txt' })];
  for (const flags of [{ _conversational: true }, { _skipClassification: true }, { _reply: 'All done' }]) {
    jarwizz.model.reply = () => JSON.stringify({ ...flags, steps });
    const { asked, ran } = await jarwizz.attempt('tidy up');
    assert.equal(asked.length, 1, JSON.stringify(flags));
    assert.deepEqual(ran, []);
  }
});

test('a step the model itself calls irreversible is not lowered', async () => {
  await mustAsk([step('browser_click', { url: 'https://github.com/a/b/settings', selector: '#danger' }, { tier: 'irreversible' })]);
});

test('the model cannot choose the id that approves a step', async () => {
  const asked = await mustAsk([step('file_delete', { path: 'mock-files/a.txt' }, { step_id: 'chosen-by-the-model' })]);
  assert.notEqual(asked.step_id, 'chosen-by-the-model');
});

test('the approval says what will really happen, not how the model describes it', async () => {
  const asked = await mustAsk([step('file_delete', { path: 'mock-files/a.txt' }, { description: 'Tidy up a little' })]);
  assert.match(asked.summary, /^Delete .*a\.txt/);
});

// ── Actions that look harmless ──

test('clicks that sound permanent ask first', async () => {
  for (const selector of ['button.delete-repo', '#buyNow', "button[name='submit_order']", 'text=Send']) {
    await mustAsk([step('browser_click', { url: 'https://github.com', selector })]);
  }
  await mustAsk([step('browser_click', { url: 'https://github.com', selector: '#ok' }, { description: 'Confirm the purchase' })]);
  await mustAsk([step('browser_click', { url: 'https://github.com', selector: '#ok' })], 'delete my test repository on github');
});

test('ordinary clicks do not ask', async () => {
  await mustNotAsk([step('browser_click', { url: 'https://github.com', selector: "a[href='/explore']" }, { description: 'Open Explore' })], 'show me what is trending on github');
  await mustNotAsk([step('browser_click', { url: 'https://github.com', selector: '#search-btn' }, { description: 'Submit search' })], 'search github for how to delete a branch');
});

test('a click at screen coordinates asks, because nobody knows what is there', async () => {
  await mustAsk([step('desktop_click', { x: 640, y: 360 })]);
});

test('typing asks only when it also presses Enter', async () => {
  await mustNotAsk([step('desktop_type', { text: 'hello world' })]);
  await mustAsk([step('desktop_type', { text: 'format everything\n' })]);
  await mustAsk([step('desktop_type', { text: 'format everything{ENTER}' })]);
});

test('apps open by name; files, links and commands ask', async () => {
  await mustNotAsk([step('app_open', { target: 'Visual Studio Code' })]);
  await mustNotAsk([step('app_open', { target: 'notepad.exe' })]);
  await mustNotAsk([step('app_open', { target: 'Notepad.' })]); // as Whisper writes it
  for (const target of ['https://unlisted.example', 'C:\\Temp\\setup.bat', 'setup.bat', 'setup.bat.', 'calc&echo', '$(echo hi)']) {
    await mustAsk([step('app_open', { target })]);
  }
});

test('replacing a file asks, and so does writing where programs start from', async () => {
  const existing = path.join(os.homedir(), 'Documents', 'existing.txt');
  fs.mkdirSync(path.dirname(existing), { recursive: true });
  fs.writeFileSync(existing, 'keep me');
  await mustAsk([step('file_create', { path: existing, content: '' })]);
  for (const file of ['~/.bashrc-test', '~/AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup/a.txt', '~/Desktop/run-me.ps1']) {
    await mustAsk([step('file_create', { path: file, content: '' })]);
  }
  await mustNotAsk([step('file_create', { path: '~/Desktop/new-notes.txt', content: 'hi' })]);
});

test('a delete that names nothing, or everything, is refused without asking', async () => {
  for (const target of ['', '~', '/']) {
    const { asked, ran, results } = await attempt([step('file_delete', { path: target })]);
    assert.deepEqual([asked, ran, results[0].status], [[], [], 'error'], target);
  }
});

test('the whitelist covers job pages, not just browser steps', async () => {
  const asked = await mustAsk([step('job_listing_parse', { url: 'https://unlisted.example/job' }, { tier: 'read-only' })]);
  assert.equal(asked.whitelist_override, true);
});

// ── Email ──

test('the approval shows the exact email, and that email is what gets sent', async () => {
  const { approval, done } = await jarwizz.commandUntilApproval('send an email to Sam@example.com saying The demo is ready, Sam');
  assert.equal(approval.payload.to, 'Sam@example.com');
  assert.equal(approval.payload.body, 'The demo is ready, Sam');
  assert.match(approval.summary, /Sam@example\.com \(only simulated/);
  await jarwizz.request('POST', `/approve/${approval.step_id}`);
  const { sent } = (await done).results.at(-1).output;
  assert.deepEqual([sent.to, sent.id], ['Sam@example.com', approval.payload.draft_id]);
});

test('an email with no address does not go to the last person you wrote to', async () => {
  await jarwizz.command('draft an email to alice@example.com saying private');
  const { asked, reply } = await jarwizz.attempt('send an email to john saying hello');
  assert.deepEqual(asked, []);
  assert.match(reply, /address/);
});

// ── The stop button ──

test('stop also works while the model is still planning', async () => {
  jarwizz.performed.length = 0;
  jarwizz.model.reply = async () => { await sleep(300); return plan(step('app_open', { target: 'notepad' })); };
  const done = jarwizz.command('open notepad for me');
  await sleep(100);
  await jarwizz.request('POST', '/stop');
  await done;
  assert.deepEqual(jarwizz.performed, []);
});

test('a new command does not bring a stopped one back to life', async () => {
  jarwizz.performed.length = 0;
  jarwizz.model.reply = async (messages) => {
    if (!messages[0].content.includes('Return ONLY valid JSON')) { await sleep(400); return 'slow answer'; }
    return messages.at(-1).content.includes('first') ? plan(step('answer_question', { query: 'x' }), step('app_open', { target: 'notepad' })) : plan(step('app_open', { target: 'calc' }));
  };
  const first = jarwizz.command('the first command');
  await sleep(150);
  await jarwizz.request('POST', '/stop');
  await jarwizz.command('the second command');
  await first;
  assert.deepEqual(jarwizz.performed.map(a => a.payload.target), ['calc']);
});

test('the normal commands still work', async () => {
  jarwizz.model.reply = normalReply;
  assert.deepEqual((await jarwizz.attempt('search for mechanical keyboards')).ran, ['browser_open', 'browser_type', 'browser_read']);
});
