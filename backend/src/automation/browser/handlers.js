const { NeedsApproval, permanentWord } = require('../../guardrails/classifier');
const { hostOf, isOnDomain } = require('../../guardrails/whitelist');
const { newPage, screenshot } = require('./playwrightRunner');

const BROWSER_TIMEOUT = 15000;
const CLICK_TIMEOUT = 8000;
// Screenshots cost ~0.5s each (encode + disk write) twice per step.
// Disabled by default for speed; error screenshots are always kept.
const TAKE_SCREENSHOTS = process.env.SCREENSHOTS === '1';

// Typing here ends with Enter, because all it does is search
const SEARCH_ENGINE = /^(?:www\.)?(?:google(?:\.[a-z]{2,3}){1,2}|bing\.com|duckduckgo\.com)$/;

/** Opens the address unless the page is already on that site */
async function visit(page, url, settleMs = 700) {
  if (!url) return;
  const host = hostOf(url);
  if (host ? isOnDomain(page.url(), host.replace(/^www\./, '')) : page.url() === url) return;
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: BROWSER_TIMEOUT });
  await page.waitForTimeout(settleMs).catch(() => {}); // let the page's own scripts add their inputs and buttons
}

/** Repair model-generated selectors that would hang Playwright (unclosed brackets etc.) */
function sanitizeSelector(sel) {
  if (!sel || typeof sel !== 'string') return '';
  let s = sel.trim();
  const open = (s.match(/\[/g) || []).length;
  const close = (s.match(/\]/g) || []).length;
  if (open !== close) s = s.substring(0, s.indexOf('['));
  return s.trim();
}

/**
 * Reads the real element just before the click, because the selector in the plan may hide what it
 * is: "#b3" can be the button that deletes a repository.
 */
async function checkClick(page, element) {
  const { labels, isField, isLink, submits } = await element.evaluate((node) => {
    const target = node.closest('a, button, input, select, textarea, [role=button]') || node;
    const isField = target.matches('select, textarea, input:not([type=submit], [type=button], [type=image], [type=reset])');
    return {
      labels: [target.innerText, target.value, target.getAttribute('aria-label'), target.title, target.querySelector('img')?.alt, target.getAttribute('name'), target.id]
        .map(label => String(label || '').trim().replace(/\s+/g, ' ')).filter(Boolean),
      isField,
      isLink: target.matches('a[href]:not([role=button])'),
      submits: target.type === 'submit' && target.form?.method === 'post',
    };
  });
  if (isField) return; // a click only puts the cursor there
  // A long link is mostly a headline ("How to delete a branch"), so there only the first word counts
  const word = permanentWord(...labels.map(label => (isLink && label.split(' ').length > 4 ? label.split(' ')[0] : label)));
  const reason = (word && `it may be permanent ("${word}")`)
    || (submits && 'it submits a form')
    || (!isLink && !labels.length && 'the button has no label');
  if (reason) throw new NeedsApproval(`Click "${(labels[0] || 'a button without a label').slice(0, 80)}" on ${hostOf(page.url()) || 'the page'}`, reason);
}

/** Clicks what the model most likely means: its CSS selector, else visible text, else a link with a word from the selector */
async function smartClick(page, wanted, approved) {
  const selector = sanitizeSelector(wanted);
  const isSelector = selector && !selector.includes('""') && !selector.includes("''");
  const words = isSelector ? wanted.replace(/[[\]'"=a-zA-Z-]*href[^\]]*\]?/g, ' ')
    .split(/[^a-zA-Z]+/)
    .filter(w => w.length > 3 && !['href', 'class', 'name', 'type', 'input', 'button', 'link'].includes(w.toLowerCase())) : [];
  const attempts = [
    ...(isSelector ? [() => page.locator(selector)] : []),
    () => page.getByText(wanted, { exact: true }),
    () => page.getByText(wanted),
    () => page.getByRole('link', { name: wanted }),
    ...words.slice(0, 3).map(word => () => page.getByRole('link', { name: word })),
  ];
  for (const find of attempts) {
    try {
      const element = find().first();
      if (await element.count() === 0) continue;
      if (!approved) await checkClick(page, element);
      await element.click({ timeout: CLICK_TIMEOUT });
      return;
    } catch (err) {
      if (err instanceof NeedsApproval) throw err;
    }
  }
  throw new Error(`Could not find clickable element matching "${wanted}"`);
}

/**
 * Smart type: tries multiple strategies to find an input field and fill it.
 * Handles cases where the model guesses wrong CSS selectors (e.g. input[type='text'] on Google).
 */
async function smartType(page, selectorStr, text, timeout) {
  // Skip empty/broken selectors
  const sel = sanitizeSelector(selectorStr);
  const hasRealSelector = sel && !sel.includes('""') && !sel.includes("''");

  // 1. Try original CSS selector (only if it looks valid)
  if (hasRealSelector) {
    try {
      const el = page.locator(sel).first();
      if (await el.count() > 0) { await el.fill(text, { timeout: CLICK_TIMEOUT }); return; }
    } catch {}
  }

  // 2. Try getByRole('textbox') — most generic
  try {
    const el = page.getByRole('textbox').first();
    if (await el.count() > 0) { await el.fill(text, { timeout: CLICK_TIMEOUT }); return; }
  } catch {}

  // 3. Try getByRole('searchbox') — for search inputs
  try {
    const el = page.getByRole('searchbox').first();
    if (await el.count() > 0) { await el.fill(text, { timeout: CLICK_TIMEOUT }); return; }
  } catch {}

  // 4. Try getByPlaceholder
  if (selectorStr) {
    try {
      const el = page.getByPlaceholder(selectorStr, { exact: false }).first();
      if (await el.count() > 0) { await el.fill(text, { timeout }); return; }
    } catch {}
  }

  // 5. Try common search input selectors (Google uses textarea, not input)
  const commonSelectors = [
    'textarea[name="q"]',       // Google (2025+ — textarea not input)
    'input[name="q"]',          // Google (legacy)
    'input[name="search"]',     // Generic search
    'textarea[name="search"]',  // Generic search
    'input[name="query"]',      // Generic
    'textarea[name="query"]',   // Generic
    'input[name="s"]',          // WordPress
    'input[type="search"]',     // HTML5 search input
    'textarea:visible',          // Any visible textarea
    'input[type="text"]',       // Generic text
    'input:visible',            // Any visible input
  ];
  for (const sel of commonSelectors) {
    try {
      const el = page.locator(sel).first();
      if (await el.count() > 0) { await el.fill(text, { timeout }); return; }
    } catch {}
  }

  // 6. Try getByLabel if selector looks like a label
  if (selectorStr) {
    try {
      const el = page.getByLabel(selectorStr, { exact: false }).first();
      if (await el.count() > 0) { await el.fill(text, { timeout }); return; }
    } catch {}
  }

  throw new Error(`Could not find input field${selectorStr ? ` matching "${selectorStr}"` : ''}`);
}

async function executeBrowserAction(actionType, payload, sharedPage, approved = false) {
  const page = sharedPage || await newPage();

  const shot = async (label) => (TAKE_SCREENSHOTS ? await screenshot(page, label).catch(() => null) : null);

  let screenshotBefore = null;
  let screenshotAfter = null;
  let output = null;

  try {
    switch (actionType) {
      case 'browser_open':
        screenshotBefore = await shot('before-open');
        await page.goto(payload.url, { waitUntil: 'domcontentloaded', timeout: BROWSER_TIMEOUT });
        // Wait for JS to render interactive elements
        await page.waitForTimeout(700).catch(() => {});
        screenshotAfter = await shot('after-open');
        output = { url: page.url(), title: await page.title() };
        break;

      case 'browser_click': {
        await visit(page, payload.url, 500);
        screenshotBefore = await shot('before-click');
        await smartClick(page, payload.selector || payload.target, approved);
        await page.waitForLoadState('domcontentloaded').catch(() => {});
        screenshotAfter = await shot('after-click');
        output = { clicked: payload.selector || payload.target, url: page.url() };
        break;
      }

      case 'browser_type': {
        await visit(page, payload.url);
        screenshotBefore = await shot('before-type');
        await smartType(page, payload.selector || payload.target, payload.text || '', BROWSER_TIMEOUT);

        if (SEARCH_ENGINE.test(hostOf(page.url()))) {
          await page.keyboard.press('Enter');
          await page.waitForLoadState('domcontentloaded').catch(() => {});
        }

        screenshotAfter = await shot('after-type');
        output = { filled: payload.text, selector: payload.selector || payload.target || 'auto-detected' };
        break;
      }

      case 'browser_scroll': {
        await visit(page, payload.url, 0);
        screenshotBefore = await shot('before-scroll');
        await page.evaluate((direction) => {
          const px = direction === 'up' ? -400 : 400;
          window.scrollBy({ top: px, behavior: 'auto' });
        }, payload.direction || 'down');
        await page.waitForTimeout(300);
        screenshotAfter = await shot('after-scroll');
        output = { scrolled: payload.direction || 'down', scrollY: await page.evaluate(() => window.scrollY) };
        break;
      }

      case 'browser_read': {
        await visit(page, payload.url);
        screenshotBefore = await shot('before-read');

        let text = '';
        // Try the model's selector first
        if (payload.selector) {
          try {
            text = await page.locator(payload.selector).first().innerText({ timeout: 5000 });
          } catch {}
        }
        // Fallback: try Google-specific selectors for search results
        if (!text) {
          const googleSelectors = [
            '#search',                    // Google search results container
            '#rso',                       // Google results
            '[data-sokoban-container]',   // Google results alt
            'main',                       // Generic main content
          ];
          for (const sel of googleSelectors) {
            try {
              const el = page.locator(sel).first();
              if (await el.count({ timeout: 2000 }) > 0) {
                text = await el.innerText({ timeout: 5000 });
                if (text.length > 50) break;
              }
            } catch {}
          }
        }
        // Ultimate fallback: read the whole page
        if (!text) {
          text = await page.evaluate(() => document.body.innerText);
        }
        // Truncate to avoid huge payloads to the LLM
        if (text.length > 4000) text = text.substring(0, 4000) + '\n...(truncated)';

        screenshotAfter = await shot('after-read');
        output = { text, url: page.url(), title: await page.title() };
        break;
      }

      default:
        throw new Error(`Unknown browser action: ${actionType}`);
    }
  } catch (err) {
    // Always capture an error screenshot for debugging
    if (!(err instanceof NeedsApproval)) await screenshot(page, 'error').catch(() => null);
    throw err;
  }

  return { page, screenshotBefore, screenshotAfter, output };
}

module.exports = { executeBrowserAction };
