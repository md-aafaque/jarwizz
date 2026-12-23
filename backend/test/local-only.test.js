/** The backend has no login, so only this computer may use it, and not the websites open in its browser. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const WebSocket = require('ws');
const { startBackend, stop } = require('./helpers');

let jarwizz;
before(async () => { jarwizz = await startBackend(); });
after(stop);

const statusWith = (headers, route = '/health') => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port: jarwizz.port, path: route, headers }, res => { res.resume(); resolve(res.statusCode); }).on('error', reject);
});

test('a website open in the browser cannot use the API', async () => {
  for (const Origin of ['https://evil.example', 'http://localhost.evil.example', 'null']) assert.equal(await statusWith({ Origin }), 403, Origin);
  assert.equal(await statusWith({ Host: 'evil.example' }), 403, 'a domain pointed at this computer');
  for (const Origin of ['http://localhost:5173', 'http://127.0.0.1:4000']) assert.equal(await statusWith({ Origin }), 200, Origin);
});

test('a website cannot listen to the WebSocket either', async () => {
  const connect = async (origin) => {
    const ws = new WebSocket(`ws://127.0.0.1:${jarwizz.port}/ws`, { origin });
    const opened = await Promise.race([once(ws, 'open').then(() => true), new Promise(resolve => ws.on('error', () => resolve(false)))]);
    ws.terminate();
    return opened;
  };
  assert.equal(await connect('https://evil.example'), false);
  assert.equal(await connect('http://localhost:5173'), true);
  assert.equal(await connect('file://'), true, 'the packaged orb window');
});

test('the backend listens on this computer only', () => {
  assert.equal(jarwizz.address, '127.0.0.1');
});
