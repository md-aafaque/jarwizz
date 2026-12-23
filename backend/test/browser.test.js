/** The real browser actions, run in a headless browser against two small local pages. */
process.env.JARWIZZ_MOCK = '1';
delete process.env.JARWIZZ_DATA_DIR;
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');
const { TEMP_DIR } = require('../src/config');
const { executeBrowserAction } = require('../src/automation/browser/handlers');
const { newPage } = require('../src/automation/browser/playwrightRunner');
const { openApp, resolveSafePath } = require('../src/automation/desktop/desktopRunner');

const PAGES = {
  '/': `<title>Home</title><main style="height:3000px"><h1>Welcome home</h1><p>This page is long enough to be read as the main content.</p>
        <input name="q" placeholder="Search"><a href="/more">More information</a></main>`,
  '/more': '<title>More</title><main>Here is the extra information behind the link.</main>',
};
// Playwright's own Chromium if it is installed, otherwise the machine's Chrome (CI runners have one)
const channel = fs.existsSync(chromium.executablePath()) ? undefined : 'chrome';

let site;
let browser;
let page;
let home;
before(async () => {
  site = http.createServer((req, res) => { res.setHeader('Content-Type', 'text/html'); res.end(PAGES[req.url] || ''); });
  await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
  home = `http://127.0.0.1:${site.address().port}/`;
  browser = await chromium.launch({ channel });
  page = await browser.newPage();
});
after(async () => {
  await browser?.close();
  site?.close();
  fs.rmSync(TEMP_DIR, { recursive: true, force: true }); // the folder this process created
});

const act = async (action, payload) => (await executeBrowserAction(action, payload, page)).output;

test('browser_open and browser_read', async () => {
  assert.equal((await act('browser_open', { url: home })).title, 'Home');
  assert.match((await act('browser_read', { url: home })).text, /Welcome home/);
});

test('browser_type fills the field, even when the model guessed the selector wrong', async () => {
  await act('browser_open', { url: home });
  await act('browser_type', { url: home, selector: "input[name='q']", text: 'cats' });
  assert.equal(await page.inputValue('input[name=q]'), 'cats');
  await act('browser_type', { url: home, selector: '#no-such-field', text: 'dogs' });
  assert.equal(await page.inputValue('input[name=q]'), 'dogs');
});

test('browser_scroll moves the page', async () => {
  await act('browser_open', { url: home });
  assert.equal((await act('browser_scroll', { url: home, direction: 'down' })).scrollY, 400);
});

test('browser_click works by selector and by visible text', async () => {
  for (const selector of ["a[href='/more']", 'More information']) {
    await act('browser_open', { url: home });
    await act('browser_click', { url: home, selector });
    assert.equal(await page.title(), 'More', selector);
  }
});

test('mock mode cannot reach the real browser or desktop', async () => {
  await assert.rejects(newPage(), /disabled in mock mode/);
  await assert.rejects(openApp(''), /disabled in mock mode/);
});

test("another user's home folder is mapped to this user's", () => {
  const expected = path.join(os.homedir(), 'Desktop', 'a.txt');
  assert.equal(resolveSafePath('C:\\Users\\Alice\\Desktop\\a.txt'), expected);
  assert.equal(resolveSafePath('~/Desktop/a.txt'), expected);
});
