/**
 * Load this first. Turns on mock mode with a throwaway data folder, and makes "~" a throwaway folder
 * too, so no path in a test can lead to a real file.
 */
process.env.JARWIZZ_MOCK = '1';
delete process.env.JARWIZZ_DATA_DIR;
const path = require('node:path');
const { TEMP_DIR } = require('../src/config');

process.env.HOME = process.env.USERPROFILE = path.join(TEMP_DIR, 'home'); // what os.homedir() returns

module.exports = { TEMP_DIR };
