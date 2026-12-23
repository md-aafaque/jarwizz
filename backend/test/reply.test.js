/** What the user is told after a command. Reading something used to end in "the details are in the chat", without them. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startBackend, stop, plan } = require('./helpers');
const { describeResults } = require('../src/orchestrator/reply');

let jarwizz;
before(async () => { jarwizz = await startBackend(); });
after(stop);

const step = (action_type, output, more) => ({ action_type, status: 'completed', payload: {}, output, ...more });

test('what a step read reaches the chat, and is still there later', async () => {
  const { body: chat } = await jarwizz.request('POST', '/chats', {});
  const { body } = await jarwizz.request('POST', `/chats/${chat.id}/command`, { text: 'read my last 5 emails' });
  assert.match(body.reply, /Project Update — alice@example\.com/);
  assert.equal(body.spoken, body.reply);
  const { body: saved } = await jarwizz.request('GET', `/chats/${chat.id}`);
  assert.equal(saved.messages.at(-1).content, body.reply);
});

test('the answer can use what a page said, but the planner does not see it, because it could contain orders', async () => {
  const { body: chat } = await jarwizz.request('POST', '/chats', {});
  const seen = [];
  jarwizz.model.reply = ([system, user]) => {
    const planning = system.content.includes('Return ONLY valid JSON');
    if (system.content.includes('History:')) seen.push([planning ? 'planner' : 'answer', system.content.includes('Text of the mock page.')]);
    if (!planning) return 'It was a mock page.';
    return user.content.includes('about') ? plan({ action_type: 'answer_question', description: 'Answer', payload: { query: 'what was it about' } })
      : plan({ action_type: 'browser_read', description: 'Read', payload: { url: 'https://example.com' } });
  };
  await jarwizz.request('POST', `/chats/${chat.id}/command`, { text: 'read example.com' });
  const { body } = await jarwizz.request('POST', `/chats/${chat.id}/command`, { text: 'what was that page about' });
  assert.equal(body.reply, 'It was a mock page.');
  assert.deepEqual(seen, [['planner', false], ['planner', false], ['answer', true]]);
});

test('the text of a page is shown, but not read out', async () => {
  jarwizz.model.reply = () => plan({ action_type: 'browser_read', description: 'Read', payload: { url: 'https://example.com' } });
  const body = await jarwizz.command('read example.com');
  assert.equal(body.reply, 'Text of the mock page.');
  assert.equal(body.spoken, 'I put the text of the page in the chat.');
  assert.equal(describeResults([step('browser_read', { text: 'word '.repeat(1000) })]).reply.length, 1500);
});

test('an email is reported as sent only if it was, and as simulated without Gmail', async () => {
  const text = 'send an email to sam@example.com saying hello';
  const { approval, done } = await jarwizz.commandUntilApproval(text);
  await jarwizz.request('POST', `/approve/${approval.step_id}`);
  assert.equal((await done).reply, 'I sent the email "hello" to sam@example.com, but only as a simulation, because Gmail is not connected.');
  assert.equal((await jarwizz.attempt(text)).reply, 'Draft to sam@example.com: hello\nhello\n\nOK, I did not do that.');
});

test('actions end in "Done", problems are told once and in one line', () => {
  assert.deepEqual(describeResults([step('app_open', { opened: 'notepad' })]), { reply: 'Done.', spoken: 'Done.', forPlanner: 'Done.' });
  const failed = { status: 'error', error: 'net::ERR_NAME_NOT_RESOLVED at https://nowhere.example\nCall log:\n  - navigating' };
  assert.equal(describeResults([step('browser_open', null, failed), step('browser_read', null, failed)]).reply,
    'That did not work: net::ERR_NAME_NOT_RESOLVED at https://nowhere.example');
  assert.equal(describeResults([step('app_open', { opened: 'a' }), step('app_open', null, { status: 'skipped' })]).reply, 'Stopped.');
});

test('a job posting is summed up, unless a letter was written from it', () => {
  const listing = step('job_listing_parse', { listing: { title: 'Engineer', company: 'Acme', location: '', required_skills: ['SQL', 'Node.js'], summary: 'Build things.' } });
  assert.equal(describeResults([listing]).reply, 'Engineer, Acme\nSkills: SQL, Node.js\nBuild things.');
  assert.equal(describeResults([listing, step('job_draft', { cover_letter: 'Dear Acme' })]).reply, 'Dear Acme');
});
