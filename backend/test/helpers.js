/**
 * Runs the real server in mock mode on a free port. node --test gives every test file its own
 * process, so each file gets its own server and its own sandbox.
 */
require('./sandbox');
const { once } = require('node:events');
const WebSocket = require('ws');
const { start, stop } = require('../src/server');
const { performed } = require('../src/mock/actions');

// The server logs every step; set DEBUG=1 to see it
if (!process.env.DEBUG) console.log = console.warn = console.error = () => {};

async function startBackend() {
  const { address, port, mockModel } = await start(0);
  const base = `http://127.0.0.1:${port}`;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const events = [];
  ws.on('message', (raw) => { events.push(JSON.parse(raw)); ws.emit('recorded'); });
  await once(ws, 'open');

  async function request(method, path, body) {
    const options = { method, headers: { Connection: 'close' } }; // a reused one can break when the machine freezes
    if (body) {
      options.headers['Content-Type'] = 'application/json';
      options.body = JSON.stringify(body);
    }
    const res = await fetch(base + path, options);
    return { status: res.status, body: await res.json() };
  }

  /** Data of the first `name` event recorded at position `from` or later. */
  async function waitFor(name, from = 0) {
    const signal = AbortSignal.timeout(30_000); // CI machines sometimes freeze for 15 seconds
    for (;;) {
      const found = events.slice(from).find(e => e.event === name);
      if (found) return found.data;
      await once(ws, 'recorded', { signal });
    }
  }

  const command = async (text) => (await request('POST', '/command', { text })).body;

  /** Sends a command that is expected to pause; `done` resolves once the plan ends. */
  async function commandUntilApproval(text) {
    const from = events.length;
    const done = command(text);
    return { approval: await waitFor('pending_approval', from), done };
  }

  /** Runs a command and says no to everything it asks. Returns what was asked and what ran anyway. */
  async function attempt(text) {
    performed.length = 0;
    const asked = [];
    const refuse = (raw) => {
      const { event, data } = JSON.parse(raw);
      if (event !== 'pending_approval') return;
      asked.push(data);
      request('POST', `/reject/${data.step_id}`);
    };
    ws.on('message', refuse);
    const body = await command(text);
    ws.off('message', refuse);
    return { ...body, asked, ran: performed.map(action => action.action_type) };
  }

  return { base, address, port, model: mockModel, request, command, commandUntilApproval, attempt, waitFor, events, performed };
}

/** JSON plan, as the model would return it */
const plan = (...steps) => JSON.stringify({ steps });

module.exports = { startBackend, stop, plan };
