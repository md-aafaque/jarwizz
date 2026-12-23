/** Commands to plans: the fixed shortcuts, and what happens to good and bad model output. */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const http = require('node:http');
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

test('a spoken command works like a typed one, although Whisper adds capitals and full stops', async () => {
  assert.match((await generatePlan('Hello Jarwizz.'))._reply, /help/);
  assert.match((await generatePlan('Thank you.'))._reply, /welcome/);
  assert.match((await generatePlan('Good morning!'))._reply, /assist/);
  assert.match((await generatePlan('Send an email to sam@example.com.'))._reply, /What should the email say/);
  const [draft] = (await generatePlan('Send an email to sam@example.com, saying I will be ten minutes late.')).steps;
  assert.equal(draft.payload.to, 'sam@example.com');
  assert.equal(draft.payload.body, 'I will be ten minutes late.');
  assert.equal(model.requests.length, 0);
});

test('a command may start with the name', async () => {
  for (const said of ['Jarwizz, open Notepad.', 'Hey Jarvis, open Notepad.', 'jarwizz open notepad']) {
    assert.equal((await generatePlan(said)).steps[0].payload.target, 'notepad', said);
  }
  for (const said of ['Thank you, Jarwizz.', 'Jarwizz, thanks!']) assert.match((await generatePlan(said))._reply, /welcome/);
  for (const said of ['Jarwizz is slow today.', 'Search for Jarvis']) {
    await generatePlan(said);
    assert.ok(model.requests.at(-1).at(-1).content.endsWith(`User command: ${said}`), said);
  }
});

test('a request to the model does not go out on a connection that is just closing', async () => {
  // Model servers close idle connections. This one does it at the worst moment: when the next request arrives.
  const used = new WeakSet();
  const server = http.createServer((req, res) => {
    if (used.has(req.socket)) return req.socket.destroy();
    used.add(req.socket);
    req.resume().on('end', () => res.end(JSON.stringify({ choices: [{ message: { content: plan({ action_type: 'app_open', tier: 'reversible', description: 'Open it', payload: { target: 'notepad' } }) } }] })));
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const url = process.env.LLAMACPP_URL;
  process.env.LLAMACPP_URL = `http://127.0.0.1:${server.address().port}`;
  try {
    for (let i = 1; i <= 5; i++) { // Node may open a second connection before it uses one again
      assert.equal((await generatePlan(`do thing ${i}`)).steps[0].action_type, 'app_open', `command ${i}`);
    }
  } finally {
    process.env.LLAMACPP_URL = url;
    server.closeAllConnections();
    server.close();
  }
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
  for (const free of ["send an email to sam@example.com telling them I'm late", 'write an email to sam@example.com about the broken heater', 'draft a reply to the last email']) await planned('{}', free);
  assert.equal(model.requests.length, 6, 'the model writes these; each is asked twice, because {} is not a plan');
});

// ── The fixed rules take only what they fully understand. Most of these were found by `npm run eval`. ──

const askedModel = async (command) => {
  model.requests.length = 0;
  await generatePlan(command);
  return model.requests.length > 0;
};

test('a job link is read, and only answered or submitted if you ask for that', async () => {
  const actions = async command => (await generatePlan(command)).steps.map(s => s.action_type.replace('job_', ''));
  const link = 'https://jobs.example.com/SWE';
  assert.deepEqual(await actions(`Apply to this job ${link}`), ['listing_parse', 'draft', 'application_submit']);
  assert.deepEqual(await actions(`write a cover letter for the job at ${link}`), ['listing_parse', 'draft']);
  assert.deepEqual(await actions(`draft an application for the job at ${link} but don't submit it`), ['listing_parse', 'draft']);
  assert.deepEqual(await actions(`read this job posting ${link} and tell me the requirements`), ['listing_parse']);
  assert.equal((await generatePlan(`Apply to this job ${link}`)).steps[0].payload.url, link);
  assert.equal(model.requests.length, 0);
  assert.equal(await askedModel('open https://example.com/jobs/apply'), true);
});

test('a command that asks for more than reading mail goes to the model', async () => {
  for (const command of ['read my last email and then delete the file invoice.pdf', 'show me how to block an email address', 'list the best mail apps', 'check my email for a message from Sam']) {
    assert.equal(await askedModel(command), true, command);
  }
  for (const [command, count] of [['read my last email', 1], ['Check my inbox, please', 3], ['show me my 7 latest emails', 7]]) {
    assert.equal((await generatePlan(command)).steps[0].payload.count, count, command);
  }
});

test('only questions about the clock are answered with the clock', async () => {
  for (const command of ['what is the weather today', 'what happened in the news yesterday', 'what time does the museum open', "what's the time in Tokyo", 'what year did the war end']) {
    assert.equal(await askedModel(command), true, command);
  }
  const weekday = days => new Date(Date.now() + days * 864e5).toLocaleDateString('en-US', { weekday: 'long' });
  assert.match((await generatePlan('What day is it tomorrow?'))._reply, new RegExp(`^Tomorrow is ${weekday(1)}`));
  assert.match((await generatePlan('what was the date yesterday'))._reply, new RegExp(`^Yesterday was ${weekday(-1)}`));
  assert.match((await generatePlan('time please'))._reply, /^It's \d/);
});

test('reading the screen needs no attached picture, but does not replace one either', async () => {
  const look = plan({ action_type: 'read_screen', description: 'Describe what the user can see', payload: { query: 'What is on screen?' } });
  assert.equal((await planned(look, "what's on my screen"))[0].action_type, 'read_screen');
  assert.equal((await planned(look, 'which picture is on my screen'))[0].action_type, 'read_screen');
  assert.equal((await planned(look, 'describe this photo'))[0].action_type, 'answer_question');
  const open = plan({ action_type: 'app_open', description: 'Open Visual Studio Code', payload: { target: 'code' } });
  assert.equal((await planned(open, 'open visual studio code'))[0].action_type, 'app_open');
});

// ── Model output ──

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
