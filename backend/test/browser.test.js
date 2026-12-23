/** The real browser actions, run in a headless browser against two small local pages. */
process.env.JARWIZZ_MOCK = '1';
delete process.env.JARWIZZ_DATA_DIR;
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const { chromium } = require('playwright');
const { TEMP_DIR } = require('../src/config');
const { NeedsApproval } = require('../src/guardrails/classifier');
const { executeBrowserAction } = require('../src/automation/browser/handlers');
const { newPage } = require('../src/automation/browser/playwrightRunner');
const { openApp } = require('../src/automation/desktop/desktopRunner');

const PAGES = {
  '/': `<title>Home</title><main style="height:3000px"><h1>Welcome home</h1><p>This page is long enough to be read as the main content.</p>
        <input name="q" placeholder="Search"><a href="/more">More information</a></main>`,
  '/more': '<title>More</title><main>Here is the extra information behind the link.</main>',
  '/settings': `<title>Settings</title><script>const done = () => { document.title = 'Clicked'; return false; };</script>
        <button id="b1" onclick="done()">Show details</button>
        <button id="b3" onclick="done()">Delete this repository</button>
        <button onclick="done()"><svg class="icon"></svg></button>
        <form method="post" onsubmit="return done()"><input name="nickname"><button id="b4">Go</button></form>
        <a id="l1" href="/more">How to delete a branch in Git</a> <a id="l2" href="/more">Delete</a>
        <a id="l3" href="/more">Delete my account and all its data</a>`,
};
// Playwright's own Chromium if it is installed, otherwise the machine's Chrome (CI runners have one)
const channel = fs.existsSync(chromium.executablePath()) ? undefined : 'chrome';

let site;
let browser;
let page;
let home;
before(async () => {
  site = http.createServer((req, res) => { res.setHeader('Content-Type', 'text/html'); res.end(PAGES[req.url.split('?')[0]] || ''); });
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
  await page.goto(home);
  await act('browser_type', { url: home, selector: "input[name='q']", text: 'cats' });
  assert.equal(await page.inputValue('input[name=q]'), 'cats');
  await act('browser_type', { url: home, selector: '#no-such-field', text: 'dogs' });
  assert.equal(await page.inputValue('input[name=q]'), 'dogs');
});

test('browser_scroll moves the page', async () => {
  await page.goto(home);
  assert.equal((await act('browser_scroll', { url: home, direction: 'down' })).scrollY, 400);
});

test('browser_click works by selector and by visible text', async () => {
  for (const selector of ["a[href='/more']", 'More information']) {
    await page.goto(home);
    await act('browser_click', { url: home, selector });
    assert.equal(await page.title(), 'More', selector);
  }
});

test('mock mode cannot reach the real browser or desktop', async () => {
  await assert.rejects(newPage(), /disabled in mock mode/);
  await assert.rejects(openApp(''), /disabled in mock mode/);
});

// ── The last check before a click ──

const click = async (selector, approved) => {
  await page.goto(new URL('/settings', home).href);
  await executeBrowserAction('browser_click', { url: home, selector }, page, approved);
  return page.title();
};

test('a click on a harmless button, a field or a headline just works', async () => {
  assert.equal(await click('#b1'), 'Clicked');
  assert.equal(await click("input[name='nickname']"), 'Settings');
  assert.equal(await click('#l1'), 'More');
});

test('a button that turns out to be permanent is not clicked without approval', async () => {
  for (const [selector, says] of [['#b3', /Delete this repository/], ['#b4', /"Go"/], ['#l2', /"Delete"/], ['#l3', /Delete my account/], ['button:has(svg)', /without a label/]]) {
    await assert.rejects(click(selector), err => err instanceof NeedsApproval && says.test(err.message), selector);
    assert.equal(await page.title(), 'Settings', `${selector} was clicked`);
  }
  assert.equal(await click('#b3', true), 'Clicked');
});

test('when nothing matches, nothing is clicked', async () => {
  await assert.rejects(click('#no-such-thing'), /Could not find/);
  assert.equal(await page.title(), 'Settings');
});

test('an address that only mentions the right site is not mistaken for it', async () => {
  await page.goto(`${home}?from=localhost`);
  const elsewhere = new URL('/more', home.replace('127.0.0.1', 'localhost')).href;
  assert.equal((await act('browser_read', { url: elsewhere })).title, 'More');
});
