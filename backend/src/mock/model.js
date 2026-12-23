/**
 * Stand-in for llama-server: the same HTTP endpoint with canned answers, so the real client
 * code (requests, JSON parsing, repair) still runs. Tests set `reply` to script the model.
 */
const http = require('http');

const step = (action_type, tier, description, payload) => ({ action_type, tier, description, payload });

// First match wins. Each entry turns a command into the steps a model would plan for it.
const PLANS = [
  [/on my screen/, () => [step('read_screen', 'read-only', 'Read the screen', { query: 'What is on screen?' })]],
  [/^(?:search for|look up|find) (.+)/, ([, query]) => [
    step('browser_open', 'reversible', 'Open Google', { url: 'https://www.google.com' }),
    step('browser_type', 'reversible', `Search for ${query}`, { url: 'https://www.google.com', selector: "textarea[name='q']", text: query }),
    step('browser_read', 'read-only', 'Read the results', { url: 'https://www.google.com' }),
  ]],
  [/^(?:open|go to|navigate to) (?:https?:\/\/)?([\w-]+(?:\.[\w-]+)+\S*)/, ([, site]) => [
    step('browser_open', 'reversible', `Open ${site}`, { url: `https://${site}` }),
  ]],
  [/^open (.+)/, ([, app]) => [step('app_open', 'reversible', `Open ${app}`, { target: app })]],
  [/^create a file called (\S+)(?: with (.+))?/, ([, name, content = '']) => [
    step('file_create', 'reversible', `Create ${name}`, { path: `mock-files/${name}`, content }),
  ]],
  [/^delete the file (\S+)/, ([, name]) => [
    step('file_delete', 'irreversible', `Delete ${name}`, { path: `mock-files/${name}` }),
  ]],
];

function mockReply(messages) {
  const last = messages[messages.length - 1].content;
  const prompt = typeof last === 'string' ? last : last.map(part => part.text || '').join(' ');
  if (prompt.startsWith('Classify the user request')) return '{"tier":1,"needsVision":false,"needsTools":true,"needsVerify":false}';
  if (prompt.startsWith('You are helping a job-seeker')) {
    return 'Dear hiring team,\n\nI would like to apply for the Software Engineer role at Acme Corp. This letter was written in mock mode.\n\nKind regards';
  }
  const command = prompt.match(/User command: ([\s\S]*)$/)?.[1].trim();
  if (command === undefined) return 'This is mock mode, so no real model wrote this answer.';
  for (const [pattern, plan] of PLANS) {
    const match = command.toLowerCase().match(pattern);
    if (match) return JSON.stringify({ steps: plan(match) });
  }
  return JSON.stringify({ steps: [step('answer_question', 'read-only', 'Answer the question', { source: 'llm', query: command })] });
}

async function startMockModel() {
  const model = { reply: mockReply, requests: [] };
  const server = http.createServer((req, res) => {
    if (req.method === 'GET') return res.end('{}'); // health and settings
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      const { messages } = JSON.parse(body);
      model.requests.push(messages);
      const content = await model.reply(messages);
      res.writeHead(content === null ? 500 : 200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  model.url = `http://127.0.0.1:${server.address().port}`;
  model.close = () => { server.closeAllConnections(); server.close(); };
  return model;
}

module.exports = { startMockModel, mockReply };
