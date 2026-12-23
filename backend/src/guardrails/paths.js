/** Turns the path in a plan into the one real file it will act on. */
const os = require('os');
const path = require('path');

const HOME = /^(?:~|%userprofile%|\$env:userprofile|\$\{?home\}?)(?=[\\/]|$)/i;
const HOME_OF_ANYONE = /^(?:[a-z]:)?[\\/](?:home|users)[\\/][^\\/]+[\\/](.+)$/i;

function contains(folder, file) {
  const relative = path.relative(folder, file);
  return !path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..';
}

/**
 * The model sometimes invents another user's home folder, or takes one from a memory saved on
 * another machine. Those paths move to this user's home. Relative paths start there as well:
 * "notes.txt" should not mean a file in the folder Jarwizz happens to run from.
 */
function resolveSafePath(filePath) {
  const home = os.homedir();
  const text = String(filePath || '').trim();
  if (!text) throw new Error('No file was named');
  if (/^[a-z][a-z\d+.-]+:\/\//i.test(text)) throw new Error(`${text} is a web address, not a file`);
  if (HOME.test(text)) return path.join(home, text.replace(HOME, ''));

  const absolute = path.resolve(home, text);
  if (path.isAbsolute(text) && contains(home, absolute)) return absolute;
  const inSomeHome = text.match(HOME_OF_ANYONE);
  return inSomeHome ? path.join(home, inSomeHome[1].replace(/[\\/]+/g, path.sep)) : absolute;
}

/** Like resolveSafePath, but refuses a drive, the home folder, Jarwizz itself, or any folder around them */
function deletablePath(filePath) {
  const target = resolveSafePath(filePath);
  // Also as it was named: Jarwizz may be installed in the home folder of another user
  for (const folder of [target, path.resolve(os.homedir(), String(filePath).trim())]) {
    if (folder === path.parse(folder).root || contains(folder, os.homedir()) || contains(folder, __dirname)) {
      throw new Error(`Jarwizz never deletes ${folder}`);
    }
  }
  return target;
}

module.exports = { contains, resolveSafePath, deletablePath };
