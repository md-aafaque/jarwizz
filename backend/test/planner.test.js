/** Commands to plans: the fixed shortcuts, and what happens to good and bad model output. */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { startBackend, stop, plan } = require('./helpers');
const { chooseChannel } = require('../src/router/chooseChannel');
const { generatePlan, parseJson } = require('../src/model/llamacppClient');

let model;
before(async () => { ({ model } = await startBackend()); });
after(stop);
beforeEach(() => { model.requests.length = 0; });

const planned = async (modelReply, command = 'do the thing') => {
  model.reply = () => modelReply;
  return (await generatePlan(command)).steps;
};

test('every action type goes to its channel', () => {
  const channels = {
    api: ['gmail_read', 'gmail_draft', 'gmail_send'],
    browser: ['browser_open', 'browser_click', 'browser_type', 'browser_scroll', 'browser_read'],
    desktop: ['app_open', 'read_screen', 'desktop_click', 'desktop_type', 'file_create', 'file_delete'],
    job: ['job_listing_parse', 'job_draft', 'job_application_submit'],
    llm: ['answer_question', 'summarize'],
  };
  for (const [channel, types] of Object.entries(channels)) {
    for (const action_type of types) assert.equal(chooseChannel({ action_type }), channel, action_type);
  }
});

test('greetings and the clock are answered without the model', async () => {
  assert.match((await generatePlan('Hello'))._reply, /help/);
  assert.match((await generatePlan('hey there'))._reply, /help/);
  assert.match((await generatePlan('what time is it?'))._reply, /^It's \d/);
  assert.match((await generatePlan("what's the date today"))._reply, new RegExp(String(new Date().getFullYear())));
  assert.equal(model.requests.length, 0);
});

test('Gmail commands use the Gmail API without the model', async () => {
  const [read] = (await generatePlan('read my last 5 emails')).steps;
  assert.deepEqual([read.action_type, read.payload.count, read.tier], ['gmail_read', 5, 'read-only']);
  const [draft] = (await generatePlan('draft an email to alice@example.com saying see you at 5')).steps;
  assert.deepEqual([draft.action_type, draft.payload.to, draft.payload.body], ['gmail_draft', 'alice@example.com', 'see you at 5']);
  const send = (await generatePlan('send the email')).steps.at(-1);
  assert.deepEqual([send.action_type, send.tier], ['gmail_send', 'irreversible']);
  assert.equal(model.requests.length, 0);
});

test('an email keeps its spelling, and its words do not change what the command means', async () => {
  const { steps } = await generatePlan("Please send an email to Sam.Lee@Example.com about Friday's demo saying Can't wait! Tell me what day, and check the list today");
  assert.deepEqual(steps.map(s => s.action_type), ['gmail_draft', 'gmail_send']);
  assert.deepEqual(steps[0].payload, { to: 'Sam.Lee@Example.com', subject: "Friday's demo", body: "Can't wait! Tell me what day, and check the list today" });
  for (const incomplete of ['send an email to john saying hello', 'send an email to sam@example.com', 'send an email']) {
    assert.match((await generatePlan(incomplete))._reply, /example/, incomplete);
  }
  assert.equal(model.requests.length, 0);
  for (const free of ["send an email to sam@example.com telling them I'm late", 'draft a reply to the last email']) await planned('{}', free);
  assert.equal(model.requests.length, 4, 'the model writes these; each is asked twice, because {} is not a plan');
});

test('a job link becomes parse, draft, submit', async () => {
  const { steps } = await generatePlan('Apply to this job https://jobs.example.com/SWE');
  assert.deepEqual(steps.map(s => s.action_type), ['job_listing_parse', 'job_draft', 'job_application_submit']);
  assert.equal(steps[0].payload.url, 'https://jobs.example.com/SWE');
  assert.equal(model.requests.length, 0);
});

test('a normal plan is used as it is', async () => {
  const steps = await planned(plan({ action_type: 'browser_open', tier: 'reversible', description: 'Open GitHub', payload: { url: 'https://github.com' } }));
  assert.deepEqual(steps.map(s => [s.action_type, s.tier, s.payload.url]), [['browser_open', 'reversible', 'https://github.com']]);
});

test('common JSON mistakes are repaired', async () => {
  const open = '{"steps":[{"description":"Open","action_type":"app_open","payload":{"target":"notepad"},"tier":"reversible"}]}';
  for (const broken of [`\`\`\`json\n${open}\n\`\`\``, `Here is the plan:\n${open}`, open.slice(0, -1)]) {
    assert.equal((await planned(broken))[0].action_type, 'app_open', broken);
  }
  const [type] = await planned('{"steps":[{"description":"Type","action_type":"browser_type","payload":{"selector":"input[name="q"]","text":"cats","url":"https://www.google.com"},"tier":"reversible"}]}');
  assert.equal(type.payload.selector, "input[name='q']");
});

test('output that is not a plan ends in a question, not an action', async () => {
  for (const reply of ['I cannot help with that.', '{"plan":[]}', '[]', '{"steps":[]}']) {
    model.reply = () => reply;
    const result = await generatePlan('do the thing');
    assert.match(result._reply, /rephrase/, reply);
  }
});

test('when the model is down the command falls back to an answer', async () => {
  assert.deepEqual((await planned(null)).map(s => s.action_type), ['answer_question']);
});

test('malformed steps are dropped and invented actions do nothing', async () => {
  const steps = await planned(JSON.stringify({ steps: ['open it', null, { action_type: 'wipe_disk', tier: 'read-only', description: 'Wipe', payload: {} }] }));
  assert.deepEqual(steps.map(s => [s.action_type, s.tier]), [['answer_question', 'read-only']]);
});

test('a missing tier is filled in from the action type', async () => {
  const steps = await planned(plan(
    { action_type: 'browser_read', description: 'Read', payload: { url: 'https://example.com' } },
    { action_type: 'browser_open', description: 'Open', payload: { url: 'https://example.com' } },
    { action_type: 'gmail_send', description: 'Send', payload: {} },
  ));
  assert.deepEqual(steps.map(s => s.tier), ['read-only', 'reversible', 'irreversible']);
});

test('parseJson reads fenced and truncated JSON', () => {
  assert.deepEqual(parseJson('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(parseJson('{"a":{"b":[1,2]}'), { a: { b: [1, 2] } });
});
