/**
 * Decides which steps need your approval. A plan comes from a language model that may have read
 * untrusted text, so nothing it says about itself is trusted: its label can raise the tier of a
 * step but never lower it, and the rules below look only at what the step would really do.
 */
const { randomUUID } = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { contains, deletablePath, resolveSafePath } = require('./paths');
const { hostOf, isWhitelisted, webAddress } = require('./whitelist');

const TIERS = ['read-only', 'reversible', 'irreversible'];

/** Every action Jarwizz can take, with the lowest tier it can have. Anything else is irreversible. */
const ACTION_TIERS = {
  __proto__: null,
  answer_question: 'read-only',
  summarize: 'read-only',
  browser_read: 'read-only',
  gmail_read: 'read-only',
  read_screen: 'read-only',
  job_listing_parse: 'read-only',
  browser_open: 'reversible',
  browser_click: 'reversible',
  browser_type: 'reversible',
  browser_scroll: 'reversible',
  app_open: 'reversible',
  desktop_type: 'reversible',
  file_create: 'reversible',
  gmail_draft: 'reversible',
  job_draft: 'reversible',
  desktop_click: 'irreversible', // nobody can tell what is at those coordinates
  file_delete: 'irreversible',
  gmail_send: 'irreversible',
  job_application_submit: 'irreversible',
};

/** Thrown by an action that finds out at the last moment that it needs a yes. The message says what it is about to do. */
class NeedsApproval extends Error {
  constructor(summary, reason) {
    super(summary);
    this.reason = reason;
  }
}

// ── Words that usually mean something cannot be taken back ──

const PERMANENT = /\b(?:delet|remov|eras|wip(?=e|ing)|destroy|discard|uninstall|deactivat|terminat|revok|reset|shutdown|reboot|poweroff|logoff|buy|purchas|checkout|pay|donat|subscrib|unsubscrib|(?<!search.*)submit(?!.*search)|send|publish|confirm|authori[sz]|transfer|withdraw|cancel)\w*/;
// These only count as verbs: "Post comment" does, "open the first post" does not
const PERMANENT_VERB = /(?:^|\b(?:and|then|to|you|please|now) )(?:post|order|share|comment|reply|book|merge|accept|agree|approve|save|update|change|invite|install)\b/;

/** The first word in these texts that sounds permanent, or null. Reads "buyNow" and "delete-repo" too. */
function permanentWord(...texts) {
  for (const text of texts) {
    const plain = String(text || '').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().replace(/[^a-z]+/g, ' ').trim();
    const match = plain.match(PERMANENT) || plain.match(PERMANENT_VERB);
    if (match) return match[0].split(' ').pop();
  }
  return null;
}

// ── Rules ──

const PLAIN_APP_NAME = /^\w[\w+-]*(?: [\w+-]+)*(?:\.exe)?$/i;
// Windows ignores dots, spaces and ":stream" after the name, so "run.bat." is still a program
const RUNS_WHEN_OPENED = /\.(?:appimage|bat|cmd|com|desktop|exe|hta|jar|jse?|lnk|msi|ps[dm]?1|pyw?|reg|scr|sh|url|vb[es]?|ws[fh])[. ]*(?::.*)?$/i;

function riskOfFile(file) {
  if (fs.existsSync(file)) return 'it replaces a file that already exists';
  if (!contains(os.homedir(), file)) return 'it is outside your home folder';
  const folders = path.relative(os.homedir(), file).split(path.sep);
  if (folders.some(name => name.startsWith('.')) || /^(?:AppData|Library)$/i.test(folders[0])) return 'programs keep their settings there';
  if (RUNS_WHEN_OPENED.test(file)) return 'the file can run as a program';
  return null;
}

/** Why this step needs a yes even if its action usually does not, or null */
function riskOf({ action_type, description }, payload, command) {
  if (payload.url && !isWhitelisted(payload.url)) return `${hostOf(payload.url) || 'this address'} is not on your whitelist`;
  switch (action_type) {
    case 'browser_click': {
      const texts = [payload.selector, payload.target, description];
      // "look up how to delete a branch": in a search, the command's words are the question
      if (!/search/i.test(texts.join(' '))) texts.push(command);
      const word = permanentWord(...texts);
      return word && `it may be permanent ("${word}")`;
    }
    case 'app_open':
      return PLAIN_APP_NAME.test(payload.target) && !permanentWord(payload.target) ? null : 'it is not a plain app name';
    case 'desktop_type':
      return /[\r\n]|\{[a-z]+\}/i.test(payload.text) ? 'it also presses keys such as Enter' : null;
    case 'file_create':
      return riskOfFile(payload.path);
    default:
      return null;
  }
}

/** The payload with its address or file settled, so that what is checked and shown is what gets used */
function settle({ action_type, payload }) {
  const settled = { ...payload };
  if (action_type === 'browser_open' || /^https?:\/\//i.test(settled.target)) settled.url ||= settled.target;
  if (settled.url) settled.url = webAddress(settled.url)?.href || String(settled.url);
  // Without the full stop that Whisper writes after "Open Notepad."
  if (action_type === 'app_open') settled.target = String(settled.target || settled.app || '').trim().replace(/[.!?]+$/, '');
  if (action_type === 'desktop_click') {
    settled.x = Number(settled.x ?? NaN);
    settled.y = Number(settled.y ?? NaN);
    if (!Number.isFinite(settled.x + settled.y)) throw new Error('No place on the screen was named');
  }
  if (action_type === 'file_create') settled.path = resolveSafePath(settled.path);
  if (action_type === 'file_delete') settled.path = deletablePath(settled.path);
  return settled;
}

/**
 * Returns the step with its final tier. `reason` says why a rule raised it; `refused` is set when
 * the step must not run even with approval.
 */
function classifyStep(step, command = '') {
  const classified = { ...step, step_id: step.step_id || randomUUID(), original_tier: step.tier };
  const known = ACTION_TIERS[step.action_type] || 'irreversible';
  classified.tier = known;
  // Reading can't do harm, so there the model's label changes nothing
  if (known !== 'read-only' && TIERS.indexOf(step.tier) > TIERS.indexOf(known)) classified.tier = step.tier;
  try {
    classified.payload = settle(step);
    const reason = riskOf(step, classified.payload, command);
    if (reason) Object.assign(classified, { tier: 'irreversible', reason });
    if (reason?.endsWith('whitelist')) classified.whitelist_override = true;
  } catch (err) {
    Object.assign(classified, { tier: 'irreversible', refused: err.message });
  }
  classified.tier_corrected = classified.tier !== step.tier;
  return classified;
}

/** What the step will really do. The model's own description may be wrong, or made to mislead. */
function describeStep({ action_type, payload: p }) {
  const site = hostOf(p.url) || 'the page';
  switch (action_type) {
    case 'browser_open': return `Open ${p.url}`;
    case 'browser_read': return `Read ${p.url}`;
    case 'browser_click': return `Click "${p.selector || p.target}" on ${site}`;
    case 'browser_type': return `Type "${p.text}" on ${site}`;
    case 'app_open': return `Open ${p.target}`;
    case 'desktop_click': return `Click at ${p.x}, ${p.y} on your screen`;
    case 'desktop_type': return `Type "${p.text}" into the window in front`;
    case 'file_create': return `${fs.existsSync(p.path) ? 'Replace' : 'Create'} ${p.path}`;
    case 'file_delete': return fs.statSync(p.path, { throwIfNoEntry: false })?.isDirectory()
      ? `Delete the folder ${p.path} and everything in it` : `Delete ${p.path}`;
    case 'gmail_draft': return `Draft an email to ${p.to}`;
    case 'gmail_send': return `Send the email "${p.subject}" to ${p.to}${p.mode === 'mock' ? ' (only simulated, because Gmail is not connected)' : ''}`;
    case 'job_listing_parse': return `Read the job posting at ${p.url}`;
    case 'job_application_submit': return `Save your application to ${p.company || 'an unknown company'} for ${p.role || 'an unknown role'} on this computer. It is not sent to the company`;
    default: return `Run "${action_type}" on ${site}`;
  }
}

module.exports = { TIERS, ACTION_TIERS, NeedsApproval, permanentWord, classifyStep, describeStep };
