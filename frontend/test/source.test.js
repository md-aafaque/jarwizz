/** What has to be true of every file in src. */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

const src = new URL('../src/', import.meta.url);
const files = readdirSync(src, { recursive: true }).filter(name => /\.jsx?$/.test(name))
  .map(name => [name, readFileSync(new URL(name.replaceAll('\\', '/'), src), 'utf8')]);

test('the browser\'s speech recognition is not used, because Chrome sends that audio to Google', () => {
  assert.ok(files.length > 10);
  for (const [name, code] of files) assert.doesNotMatch(code, /SpeechRecognition/, name);
});

test('no address starts at the page, because the built desktop app is a file and not a page of the backend', () => {
  for (const [name, code] of files) assert.doesNotMatch(code, /(?:fetch\(|(?:src|href)=\{?)["'`]\//, name);
});

test('the built desktop app asks the backend itself', async () => {
  globalThis.window = { location: { protocol: 'file:' } };
  assert.equal((await import('../src/api.js?built')).API, 'http://127.0.0.1:4000');
  globalThis.window.location.protocol = 'http:';
  assert.equal((await import('../src/api.js?dev')).API, '');
});
