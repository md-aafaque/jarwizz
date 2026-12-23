/** The HTTP API the dashboard and the voice service use. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startBackend, stop, plan } = require('./helpers');
const { DATA_DIR } = require('../src/config');

let jarwizz;
let api;
before(async () => { jarwizz = await startBackend(); api = jarwizz.request; });
after(stop);

test('health reports mock mode', async () => {
  assert.deepEqual((await api('GET', '/health')).body, { status: 'ok', service: 'jarwizz-backend', gmail: 'mock', mock: true });
});

test('a command without text is refused', async () => {
  for (const body of [{}, { text: '' }, { text: 42 }]) assert.equal((await api('POST', '/command', body)).status, 400);
});

test('preferences can be set, read, listed and removed', async () => {
  await api('POST', '/preferences', { key: 'user_name', value: 'Alice' });
  assert.equal((await api('GET', '/preferences/user_name')).body.value, 'Alice');
  assert.equal((await api('GET', '/preferences')).body.length, 1);
  await api('DELETE', '/preferences/user_name');
  assert.equal((await api('GET', '/preferences/user_name')).status, 404);
  assert.equal((await api('POST', '/preferences', { key: 'x' })).status, 400);
});

test('every stored time says that it is UTC', async () => {
  // The dashboard shows them and sorts by them. Otherwise, a new question lands above the old ones west of London.
  const { body: created } = await api('POST', '/chats', { title: 'Times' });
  await api('POST', `/chats/${created.id}/command`, { text: 'open notepad' });
  const { body: chat } = await api('GET', `/chats/${created.id}`);
  const { body: renamed } = await api('PATCH', `/chats/${created.id}`, { title: 'Renamed' });
  const { body: [listed] } = await api('GET', '/chats');
  const { body: [task] } = await api('GET', '/memory/history?limit=1');
  assert.equal(chat.messages.length, 2);
  for (const time of [created.created_at, renamed.updated_at, listed.updated_at, task.timestamp, ...chat.messages.map(m => m.created_at)]) {
    assert.match(time, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    assert.ok(Math.abs(Date.now() - new Date(time)) < 60_000, time);
  }
});

test('stored facts about the user reach the model that answers', async () => {
  await api('POST', '/preferences', { key: 'favourite_colour', value: 'teal' });
  await jarwizz.command('which colour do I like most');
  const [system] = jarwizz.model.requests.at(-1);
  assert.match(system.content, /favourite_colour: teal/);
});

test('an answer gets the command, and what the plan has just read', async () => {
  const command = 'show me my emails and tell me if one is urgent';
  const normalReply = jarwizz.model.reply;
  jarwizz.model.reply = ([system]) => (system.content.includes('Return ONLY valid JSON')
    ? plan({ action_type: 'gmail_read', payload: { count: 3 } }, { action_type: 'answer_question', payload: { source: 'assistant' } })
    : 'None of them is urgent.');
  await jarwizz.command(command);
  jarwizz.model.reply = normalReply;
  const [system, question] = jarwizz.model.requests.at(-1);
  assert.equal(question.content, command);
  assert.match(system.content, /alice@example\.com: Project Update/);
});

test('finished commands show up in the history', async () => {
  await jarwizz.command('search for mechanical keyboards');
  const [task] = (await api('GET', '/memory/history?limit=1')).body;
  assert.equal(task.command, 'search for mechanical keyboards');
  assert.match(task.summary, /\[completed\] Open Google/);
});

test('a safe multi-step command runs without asking', async () => {
  const { results } = await jarwizz.command('look up the tallest building');
  assert.deepEqual(results.map(r => [r.action_type, r.status, r.approval_status]), [
    ['browser_open', 'completed', 'auto'], ['browser_type', 'completed', 'auto'], ['browser_read', 'completed', 'auto'],
  ]);
});

test('reading email returns the mock inbox', async () => {
  const { results, reply } = await jarwizz.command('read my last 2 emails');
  assert.equal(results[0].output.emails.length, 2);
  assert.ok(reply);
});

test('a chat keeps its messages and takes its title from the first one', async () => {
  const { body: chat } = await api('POST', '/chats', {});
  const { body } = await api('POST', `/chats/${chat.id}/command`, { text: 'why is the sky blue' });
  assert.match(body.reply, /mock mode/);
  const { body: saved } = await api('GET', `/chats/${chat.id}`);
  assert.equal(saved.title, 'why is the sky blue');
  assert.deepEqual(saved.messages.map(m => m.role), ['user', 'assistant']);

  const recall = await api('POST', `/chats/${chat.id}/command`, { text: 'list my previous prompts' });
  assert.match(recall.body.reply, /why is the sky blue/);

  assert.equal((await api('PATCH', `/chats/${chat.id}`, { title: 'Sky' })).body.title, 'Sky');
  await api('DELETE', `/chats/${chat.id}`);
  assert.equal((await api('GET', `/chats/${chat.id}`)).status, 404);
});

test('a chat command asks the model only once', async () => {
  const { body: chat } = await api('POST', '/chats', {});
  const before = jarwizz.model.requests.length;
  const { body } = await api('POST', `/chats/${chat.id}/command`, { text: 'search for a list of prompts' });
  assert.equal(body.results[0].action_type, 'browser_open');
  await api('POST', `/chats/${chat.id}/command`, { text: 'what did I just ask' }); // answered from the chat itself
  assert.equal(jarwizz.model.requests.length - before, 1);
});

test('a chat takes one command at a time', async () => {
  const { body: chat } = await api('POST', '/chats', {});
  const from = jarwizz.events.length;
  const first = api('POST', `/chats/${chat.id}/command`, { text: 'delete the file notes.txt' });
  const approval = await jarwizz.waitFor('pending_approval', from);
  assert.equal(approval.chat_id, chat.id);
  assert.equal((await api('POST', `/chats/${chat.id}/command`, { text: 'hello' })).status, 409);
  await api('POST', `/reject/${approval.step_id}`);
  assert.equal((await first).status, 200);
  assert.equal((await api('POST', '/chats/none/command', { text: 'hello' })).status, 404);
});

test('several commands at once all finish', async () => {
  const replies = await Promise.all(['read my emails', 'draft an email to a@example.com saying hi', 'open github.com'].map(jarwizz.command));
  assert.ok(replies.every(r => r.results[0].status === 'completed'));
});

test('uploads are stored and served back', async () => {
  const data = Buffer.from('hello').toString('base64');
  const { body } = await api('POST', '/upload', { attachments: [{ name: 'note.txt', type: 'text/plain', data }, {}] });
  assert.equal(body.attachments.length, 1);
  const res = await fetch(jarwizz.base + body.attachments[0].url);
  assert.equal(await res.text(), 'hello');
});

test('a domain added to the whitelist stops asking', async () => {
  const { approval, done } = await jarwizz.commandUntilApproval('open docs.example.org');
  await api('POST', `/reject/${approval.step_id}`);
  await done;
  await api('POST', '/whitelist', { domain: 'docs.example.org' });
  assert.ok((await api('GET', '/whitelist')).body.includes('docs.example.org'));
  assert.equal((await jarwizz.command('open docs.example.org')).results[0].approval_status, 'auto');
  for (const body of [{}, { domain: 'com' }]) assert.equal((await api('POST', '/whitelist', body)).status, 400);
});

test('an approved job application is written from the stored profile', async () => {
  await api('POST', '/job/profile', { key: 'full_name', value: 'Test Applicant' });
  assert.equal((await api('GET', '/job/profile')).body[0].value, 'Test Applicant');
  const { approval, done } = await jarwizz.commandUntilApproval('apply to this job https://example.com/jobs/1');
  await api('POST', `/approve/${approval.step_id}`);
  const saved = (await done).results.at(-1).output;
  assert.ok(saved.file.startsWith(path.join(DATA_DIR, 'applications')));
  assert.match(fs.readFileSync(saved.file, 'utf8'), /Company: Acme Corp/);
  assert.ok(jarwizz.model.requests.some(messages => messages[0].content.includes('full_name: Test Applicant')));
});
