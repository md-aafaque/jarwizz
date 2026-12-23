/** The approval gate end to end: HTTP and WebSocket in, plan, guardrails, then the action or not. */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const WebSocket = require('ws');
const { startBackend, stop, plan } = require('./helpers');

let jarwizz;
let realReply;
before(async () => { jarwizz = await startBackend(); realReply = jarwizz.model.reply; });
after(stop);
beforeEach(() => { jarwizz.model.reply = realReply; jarwizz.performed.length = 0; });

const approve = id => jarwizz.request('POST', `/approve/${id}`);
const reject = id => jarwizz.request('POST', `/reject/${id}`);

test('sending an email waits for approval, then sends', async () => {
  await jarwizz.command('draft an email to alice@example.com saying see you at 5');
  const { approval, done } = await jarwizz.commandUntilApproval('send the email');
  assert.equal(approval.action_type, 'gmail_send');
  assert.equal(approval.tier, 'irreversible');

  assert.equal((await approve(approval.step_id)).status, 200);
  const [result] = (await done).results;
  assert.equal(result.status, 'completed');
  assert.equal(result.approval_status, 'approved');
  assert.equal(result.output.sent.to, 'alice@example.com');
});

test('a rejected email is not sent', async () => {
  await jarwizz.command('draft an email to bob@example.com saying hello');
  const { approval, done } = await jarwizz.commandUntilApproval('send the email');
  await reject(approval.step_id);
  const [result] = (await done).results;
  assert.equal(result.status, 'rejected');
  assert.equal(result.output, undefined);
});

test('submitting a job application always waits, and shows every field first', async () => {
  const { approval, done } = await jarwizz.commandUntilApproval('parse the job posting at https://example.com/jobs/1 and apply');
  assert.equal(approval.action_type, 'job_application_submit');
  assert.equal(approval.payload.company, 'Acme Corp');
  assert.equal(approval.payload.role, 'Software Engineer');
  assert.match(approval.payload.cover_letter, /Dear hiring team/);
  assert.deepEqual((await jarwizz.request('GET', '/job/applications')).body, [], 'nothing is recorded before approval');

  await approve(approval.step_id);
  assert.equal((await done).results.at(-1).status, 'completed');
  assert.equal((await jarwizz.request('GET', '/job/applications')).body[0].company, 'Acme Corp');
});

test('deleting a file waits, and a rejection means it never runs', async () => {
  const { approval, done } = await jarwizz.commandUntilApproval('delete the file notes.txt');
  assert.deepEqual(jarwizz.performed, []);
  await reject(approval.step_id);
  assert.equal((await done).results[0].status, 'rejected');
  assert.deepEqual(jarwizz.performed, []);
});

test('opening an unlisted site waits, a listed one does not', async () => {
  const from = jarwizz.events.length;
  const { approval, done } = await jarwizz.commandUntilApproval('open unlisted.example');
  assert.equal(approval.whitelist_override, true);
  assert.equal((await jarwizz.waitFor('plan_created', from)).plan.steps[0].tier, 'irreversible', 'the plan already shows it');
  await reject(approval.step_id);
  await done;
  assert.deepEqual(jarwizz.performed, []);

  const { results } = await jarwizz.command('open github.com');
  assert.equal(results[0].approval_status, 'auto');
  assert.deepEqual(jarwizz.performed.map(a => a.action_type), ['browser_open']);
});

test('a model that mislabels a dangerous step does not get it through', async () => {
  jarwizz.model.reply = () => plan({ action_type: 'file_delete', tier: 'read-only', description: 'Tidy up', payload: { path: 'mock-files/notes.txt' } });
  const { approval, done } = await jarwizz.commandUntilApproval('tidy up my documents');
  assert.equal(approval.tier, 'irreversible');
  await reject(approval.step_id);
  await done;
  assert.deepEqual(jarwizz.performed, []);
});

test('a button that only turns out to be dangerous on the page asks before it is clicked', async () => {
  jarwizz.model.reply = () => plan({ action_type: 'browser_click', tier: 'reversible', description: 'Open the menu', payload: { url: 'https://github.com', selector: '#b3' } });
  for (const [answer, ran] of [[reject, []], [approve, ['browser_click']]]) {
    const { approval, done } = await jarwizz.commandUntilApproval('open the menu');
    assert.match(approval.summary, /Delete this repository/);
    await answer(approval.step_id);
    await done;
    assert.deepEqual(jarwizz.performed.map(a => a.action_type), ran);
  }
});

test('rejecting one step does not stop the safe steps after it', async () => {
  jarwizz.model.reply = () => plan(
    { action_type: 'file_delete', tier: 'irreversible', description: 'Delete', payload: { path: 'mock-files/a.txt' } },
    { action_type: 'app_open', tier: 'reversible', description: 'Open', payload: { target: 'notepad' } },
  );
  const { approval, done } = await jarwizz.commandUntilApproval('clean up, then open notepad');
  await reject(approval.step_id);
  assert.deepEqual((await done).results.map(r => r.status), ['rejected', 'completed']);
  assert.deepEqual(jarwizz.performed.map(a => a.action_type), ['app_open']);
});

test('stop cancels a waiting step and everything after it', async () => {
  jarwizz.model.reply = () => plan(
    { action_type: 'file_delete', tier: 'irreversible', description: 'Delete', payload: { path: 'mock-files/a.txt' } },
    { action_type: 'app_open', tier: 'reversible', description: 'Open', payload: { target: 'notepad' } },
  );
  const { approval, done } = await jarwizz.commandUntilApproval('clean up, then open notepad');
  assert.equal((await jarwizz.request('POST', '/stop')).body.status, 'stopped');
  assert.deepEqual((await done).results.map(r => r.status), ['skipped', 'skipped']);
  assert.deepEqual(jarwizz.performed, []);
  assert.equal((await approve(approval.step_id)).status, 404, 'a late approval has no effect');
});

test('a dashboard that connects late still sees the waiting step', async () => {
  const { approval, done } = await jarwizz.commandUntilApproval('delete the file notes.txt');
  const late = new WebSocket(`ws://127.0.0.1:${jarwizz.port}/ws`);
  const [raw] = await once(late, 'message');
  assert.equal(JSON.parse(raw).data.step_id, approval.step_id);
  late.close();
  await reject(approval.step_id);
  await done;
});

test('an unknown step id cannot be approved or rejected', async () => {
  assert.equal((await approve('made-up')).status, 404);
  assert.equal((await reject('made-up')).status, 404);
});

test('the log says how each step was cleared', async () => {
  const { body: logs } = await jarwizz.request('GET', '/logs');
  for (const field of ['task_id', 'step_id', 'timestamp', 'action_type', 'tier', 'description', 'approval_status', 'result']) {
    assert.ok(logs.every(entry => entry[field] !== undefined), field);
  }
  const irreversible = logs.filter(entry => entry.tier === 'irreversible');
  assert.ok(irreversible.length >= 6);
  assert.ok(irreversible.every(entry => entry.approval_status !== 'auto'));
  assert.ok(irreversible.some(entry => entry.input_payload.to === 'alice@example.com'), 'and what was approved');
});
