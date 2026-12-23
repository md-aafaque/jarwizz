const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');

const { DATA_DIR, MOCK } = require('../../config');

const SCREENSHOT_DIR = path.join(DATA_DIR, 'screenshots');

let browser = null;
let context = null;

async function getBrowser() {
  if (MOCK) throw new Error('the browser is disabled in mock mode');
  if (!browser) {
    browser = await chromium.launch({ headless: false }).catch(err => {
      if (!/Executable doesn't exist/.test(err.message)) throw err;
      throw new Error('The browser for automation is not installed. Run "npx playwright install chromium" in the backend folder.');
    });
  }
  return browser;
}

async function getContext() {
  if (!context) {
    const b = await getBrowser();
    context = await b.newContext({
      viewport: { width: 1280, height: 720 },
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    });
  }
  return context;
}

async function newPage() {
  const ctx = await getContext();
  return ctx.newPage();
}

async function closeBrowser() {
  if (context) { await context.close().catch(() => {}); context = null; }
  if (browser) { await browser.close().catch(() => {}); browser = null; }
}

async function screenshot(page, label) {
  if (!fs.existsSync(SCREENSHOT_DIR)) fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  const filename = `${label}-${Date.now()}.png`;
  const filepath = path.join(SCREENSHOT_DIR, filename);
  await page.screenshot({ path: filepath, fullPage: false });
  return filepath;
}

module.exports = { getBrowser, getContext, newPage, closeBrowser, screenshot };
