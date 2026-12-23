const fs = require('fs');
const { WHITELIST_FILE } = require('../config');

const DEFAULT_WHITELIST = [
  'example.com',
  'github.com',
  'wikipedia.org',
  'stackoverflow.com',
  'google.com',
  'news.ycombinator.com',
];

function loadWhitelist() {
  if (fs.existsSync(WHITELIST_FILE)) {
    try {
      return JSON.parse(fs.readFileSync(WHITELIST_FILE, 'utf-8'));
    } catch {
      return DEFAULT_WHITELIST;
    }
  }
  return DEFAULT_WHITELIST;
}

/** The parsed URL of a web address, with or without "https://" in front. Null for anything else. */
function webAddress(text) {
  const address = String(text).trim();
  const full = /^[a-z][a-z\d+.-]*:\/\//i.test(address) ? address : `https://${address}`;
  const url = URL.canParse(full) ? new URL(full) : null;
  return url && /^https?:$/.test(url.protocol) ? url : null;
}

const hostOf = url => webAddress(url)?.hostname || null;

/** True if the address is on the domain or one of its subdomains */
function isOnDomain(url, domain) {
  const host = hostOf(url);
  return host !== null && (host === domain || host.endsWith(`.${domain}`));
}

const isWhitelisted = url => loadWhitelist().some(domain => isOnDomain(url, domain));

function addToWhitelist(urlOrDomain) {
  const domain = hostOf(urlOrDomain)?.replace(/^www\./, '');
  // A bare ending such as "com" would let in every site that uses it
  if (!domain || !(domain.includes('.') || domain === 'localhost')) throw new Error(`Not a domain: ${urlOrDomain}`);
  const list = loadWhitelist();
  if (!list.includes(domain)) fs.writeFileSync(WHITELIST_FILE, JSON.stringify([...list, domain], null, 2));
  return domain;
}

module.exports = { webAddress, hostOf, isOnDomain, isWhitelisted, addToWhitelist, loadWhitelist };
