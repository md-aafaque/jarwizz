/**
 * Where runtime data lives, and whether actions are real.
 *
 *   JARWIZZ_DATA_DIR   keep the database, logs, uploads, screenshots, whitelist and
 *                      saved applications in this folder instead of their usual places
 *   JARWIZZ_MOCK=1     (or `npm run mock`) fake the model, browser, desktop and Gmail, ignore
 *                      backend/.env, and keep data in a throwaway folder unless one is set
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const BACKEND_DIR = path.join(__dirname, '..');
const MOCK = process.env.JARWIZZ_MOCK === '1' || process.argv.includes('--mock');

if (!MOCK) require('dotenv').config({ path: path.join(BACKEND_DIR, '.env') });

const TEMP_DIR = MOCK && !process.env.JARWIZZ_DATA_DIR
  ? fs.mkdtempSync(path.join(os.tmpdir(), 'jarwizz-mock-'))
  : null;
const customDir = process.env.JARWIZZ_DATA_DIR || TEMP_DIR;
if (customDir) fs.mkdirSync(customDir, { recursive: true });

module.exports = {
  MOCK,
  TEMP_DIR, // deleted when a mock-mode server stops
  DATA_DIR: customDir || BACKEND_DIR,
  WHITELIST_FILE: path.join(customDir || path.join(BACKEND_DIR, '..'), 'whitelist.json'),
  APPLICATIONS_DIR: customDir
    ? path.join(customDir, 'applications')
    : path.join(os.homedir(), 'Desktop', 'jarwizz-applications'),
};
