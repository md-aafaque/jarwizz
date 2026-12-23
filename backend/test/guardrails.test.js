/** The rules that decide which steps need approval. No model, no network. */
process.env.JARWIZZ_MOCK = '1';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { TEMP_DIR, WHITELIST_FILE } = require('../src/config');
const { validateTier, classifyPlan } = require('../src/guardrails/classifier');
const { isWhitelisted, addToWhitelist, enforceDomainWhitelist } = require('../src/guardrails/whitelist');

after(() => fs.rmSync(TEMP_DIR, { recursive: true, force: true }));

const LABELS = ['read-only', 'reversible', 'irreversible', 'basic', undefined];

for (const action_type of ['gmail_send', 'job_application_submit', 'file_delete', 'form_submit', 'app_submit', 'payment', 'account_settings_change']) {
  test(`${action_type} is irreversible whatever tier the model gives it`, () => {
    for (const tier of LABELS) assert.equal(validateTier({ action_type, tier }).tier, 'irreversible');
  });
}

test('an action type the guardrails do not know is irreversible', () => {
  for (const action_type of ['format_disk', 'unknown', '', undefined]) {
    for (const tier of LABELS) assert.equal(validateTier({ action_type, tier }).tier, 'irreversible');
  }
});

test('an action that changes something cannot be labelled read-only', () => {
  for (const action_type of ['browser_click', 'browser_type', 'app_open', 'file_create', 'desktop_click', 'desktop_type', 'gmail_draft', 'job_draft']) {
    assert.equal(validateTier({ action_type, tier: 'read-only' }).tier, 'reversible');
  }
});

test('classification records what the model said', () => {
  const [step] = classifyPlan({ steps: [{ action_type: 'gmail_send', tier: 'read-only' }] }).steps;
  assert.equal(step.original_tier, 'read-only');
  assert.equal(step.tier_corrected, true);
  assert.ok(step.step_id);
});

test('listed domains and their subdomains are whitelisted', () => {
  for (const url of ['https://github.com/nodejs/node', 'https://www.google.com/search?q=a', 'https://en.wikipedia.org/wiki/Cat', 'http://example.com:8080/', 'github.com']) {
    assert.equal(isWhitelisted(url), true, url);
  }
});

test('lookalike domains are not whitelisted', () => {
  for (const url of ['https://notgithub.com', 'https://github.com.evil.example', 'https://github-com.example', 'https://github.com@evil.example/', 'https://evil.example/?next=github.com', 'https://evil.example/github.com']) {
    assert.equal(isWhitelisted(url), false, url);
  }
});

test('a step on an unlisted domain is forced to irreversible', () => {
  for (const tier of ['read-only', 'reversible']) {
    const step = enforceDomainWhitelist({ action_type: 'browser_read', tier, payload: { url: 'https://unlisted.example' } });
    assert.equal(step.tier, 'irreversible');
    assert.equal(step.whitelist_override, true);
  }
  assert.equal(enforceDomainWhitelist({ action_type: 'browser_open', tier: 'reversible', payload: { url: 'https://github.com' } }).tier, 'reversible');
});

test('adding a domain lasts, and only in the data folder', () => {
  addToWhitelist('https://docs.python.org/3/');
  assert.equal(isWhitelisted('https://docs.python.org/3/library'), true);
  assert.ok(WHITELIST_FILE.startsWith(TEMP_DIR));
  assert.ok(JSON.parse(fs.readFileSync(WHITELIST_FILE, 'utf8')).includes('docs.python.org'));
});
