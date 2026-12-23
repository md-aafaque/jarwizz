/**
 * Phase 9 — Desktop control runner (v2).
 * Screenshot capture + input automation, with screen understanding via
 * describeScreen() from the shared llama.cpp client (single vision-capable
 * model — no separate vision integration).
 *
 * Two platform backends:
 *   win32 — PowerShell (.NET CopyFromScreen, SendKeys, user32 mouse_event)
 *   linux — XDG desktop portal for capture, ydotool (uinput) for input,
 *           gio/gtk-launch/xdg-open for launching apps. See docs/06-SETUP-GUIDE.md §9.
 */
const { execFile, execFileSync, execSync, spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { promisify } = require('util');
const { NeedsApproval } = require('../../guardrails/classifier');
const { deletablePath, resolveSafePath } = require('../../guardrails/paths');

const IS_WIN = process.platform === 'win32';
const PORTAL_SCRIPT = path.join(__dirname, 'portal_screenshot.py');

let _describeScreen = null;
function getDescribeScreen() {
  if (!_describeScreen) {
    // Lazy require so this module can be loaded without the model server running
    ({ describeScreen } = require('../../model/llamacppClient'));
    _describeScreen = describeScreen;
  }
  return _describeScreen;
}

// ── Screenshot ──────────────────────────────────────────────────────────────

/** Capture the full virtual screen to a PNG Buffer via .NET CopyFromScreen (async, non-blocking). */
function screenshotWindows() {
  return new Promise((resolve, reject) => {
    const script = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$b = [System.Windows.Forms.SystemInformation]::VirtualScreen
$bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($b.X, $b.Y, 0, 0, $bmp.Size)
$ms = New-Object System.IO.MemoryStream
$bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $bmp.Dispose()
[Convert]::ToBase64String($ms.ToArray())
`;
    const child = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', '-'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', d => out += d.toString());
    child.stderr.on('data', d => err += d.toString());
    child.on('error', reject);
    child.on('close', code => {
      if (code !== 0) return reject(new Error(`screenshot failed: ${err.trim()}`));
      const line = out.split('\n').filter(l => l.trim()).pop();
      if (!line) return reject(new Error('screenshot: empty output'));
      try { resolve(Buffer.from(line.trim(), 'base64')); } catch (e) { reject(e); }
    });
    child.stdin.write(script);
    child.stdin.end();
    setTimeout(() => { try { child.kill(); } catch {} ; reject(new Error('screenshot timeout')); }, 10000);
  });
}

/**
 * Capture via the XDG desktop portal. Wayland compositors do not expose the
 * screen to ordinary X11 grabs (`import -window root` returns nothing), and
 * GNOME 47+ rejects direct org.gnome.Shell.Screenshot calls, so the portal is
 * the only supported path. Requires an active desktop session on DBUS.
 */
function screenshotLinux() {
  const dest = path.join(os.tmpdir(), `jarwizz-shot-${process.pid}-${Date.now()}.png`);
  try {
    execFileSync(process.env.JARWIZZ_PYTHON || 'python3', [PORTAL_SCRIPT, dest], {
      encoding: 'utf8',
      timeout: 40000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return fs.readFileSync(dest);
  } catch (err) {
    const detail = (err.stderr || err.message || '').toString().trim();
    throw new Error(`screenshot failed (XDG portal): ${detail}`);
  } finally {
    try { fs.rmSync(dest, { force: true }); } catch {}
  }
}

async function takeScreenshot() {
  return IS_WIN ? screenshotWindows() : screenshotLinux();
}

/**
 * Vision-grounded screen reading — captures a screenshot and describes it via
 * the same Qwen3-VL model used for planning (describeScreen built in Phase 1).
 * Returns the raw buffer too so callers that also want the image don't have to
 * capture a second time (on Wayland every capture is a portal round-trip).
 */
async function readScreen(prompt = "Describe what's visible on this screen in one paragraph — list windows, buttons, and any text you can read.") {
  const imageBuffer = await takeScreenshot();
  const describe = getDescribeScreen();
  const description = await describe(imageBuffer, prompt);
  return { description, screenshot: imageBuffer, screenshot_bytes: imageBuffer.length };
}

// ── Launching applications ──────────────────────────────────────────────────

/**
 * Windows app names the planner and stored memories still reach for, mapped to
 * their usual GNOME counterparts. Falls through to the literal name when the
 * user asks for something already installed under its real name.
 */
const LINUX_APP_ALIASES = {
  notepad: ['gnome-text-editor', 'gedit', 'kate'],
  wordpad: ['gnome-text-editor', 'libreoffice'],
  explorer: ['nautilus', 'dolphin', 'thunar'],
  'file explorer': ['nautilus', 'dolphin', 'thunar'],
  files: ['nautilus', 'dolphin', 'thunar'],
  calc: ['gnome-calculator', 'kcalc'],
  calculator: ['gnome-calculator', 'kcalc'],
  cmd: ['gnome-terminal', 'kgx', 'konsole', 'alacritty'],
  terminal: ['kgx', 'gnome-terminal', 'konsole', 'alacritty'],
  powershell: ['kgx', 'gnome-terminal', 'konsole'],
  mspaint: ['gnome-paint', 'pinta', 'krita'],
  chrome: ['google-chrome-stable', 'google-chrome', 'chromium'],
  browser: ['xdg-open-default-browser'],
  settings: ['gnome-control-center', 'systemsettings'],
};

function commandExists(cmd) {
  try {
    execFileSync('/bin/sh', ['-c', 'command -v "$1"', 'sh', cmd], { stdio: 'ignore' });
    return true;
  } catch { return false; }
}

/** Find an installed .desktop entry whose id or Name matches `name`. */
function findDesktopEntry(name) {
  const dirs = [
    path.join(os.homedir(), '.local/share/applications'),
    '/usr/local/share/applications',
    '/usr/share/applications',
    '/var/lib/flatpak/exports/share/applications',
    path.join(os.homedir(), '.local/share/flatpak/exports/share/applications'),
  ];
  const needle = name.toLowerCase();
  for (const dir of dirs) {
    let entries;
    try { entries = fs.readdirSync(dir); } catch { continue; }
    // Exact id match first (org.gnome.Calculator.desktop for "gnome-calculator" won't hit,
    // but "nautilus.desktop" and "google-chrome.desktop" will).
    const exact = entries.find(f => f.toLowerCase() === `${needle}.desktop`);
    if (exact) return path.join(dir, exact);
    for (const file of entries) {
      if (!file.endsWith('.desktop')) continue;
      if (file.toLowerCase().includes(needle)) return path.join(dir, file);
    }
  }
  return null;
}

function launchDetached(cmd, args = []) {
  spawn(cmd, args, { detached: true, stdio: 'ignore' }).unref();
}

function openAppLinux(name) {
  // URLs and file paths go to the desktop's default handler.
  if (/^(https?|file|mailto):/i.test(name) || name.startsWith('/') || name.startsWith('~')) {
    launchDetached('xdg-open', [name.replace(/^~/, os.homedir())]);
    return { opened: name, via: 'xdg-open' };
  }

  const candidates = [name, ...(LINUX_APP_ALIASES[name.toLowerCase()] || [])];

  // 1. An executable on PATH is the most predictable route.
  for (const cand of candidates) {
    if (cand !== 'xdg-open-default-browser' && commandExists(cand)) {
      launchDetached(cand);
      return { opened: cand, via: 'exec' };
    }
  }

  // 2. Otherwise look for a matching .desktop entry (covers Flatpaks and
  //    apps whose binary name differs from their display name).
  for (const cand of candidates) {
    const entry = findDesktopEntry(cand);
    if (entry) {
      launchDetached('gio', ['launch', entry]);
      return { opened: cand, via: `desktop-entry:${path.basename(entry)}` };
    }
  }

  // 3. "browser" with nothing better — hand the default browser a blank page.
  if (candidates.includes('xdg-open-default-browser')) {
    launchDetached('xdg-open', ['about:blank']);
    return { opened: 'default browser', via: 'xdg-open' };
  }

  throw new Error(`app_open: no executable or .desktop entry found for "${name}"`);
}

/** Open an application by name. */
async function openApp(target) {
  const name = (target || '').trim();
  if (!name) throw new Error('app_open: no target');
  let result;
  if (IS_WIN) {
    try {
      // The name travels in an environment variable, so no shell ever reads it as a command
      await promisify(execFile)('powershell', ['-NoProfile', '-NonInteractive', '-Command', 'Start-Process -FilePath $env:JARWIZZ_OPEN'],
        { env: { ...process.env, JARWIZZ_OPEN: name }, windowsHide: true });
    } catch {
      throw new Error(`Could not find an app called "${name}"`);
    }
    result = { opened: name };
  } else {
    result = openAppLinux(name);
  }
  await new Promise(r => setTimeout(r, 1000));
  return result;
}

// ── Input automation ────────────────────────────────────────────────────────

/**
 * ydotool talks to a uinput device through ydotoold, so it works on Wayland
 * where xdotool only reaches XWayland clients. Setup is a one-time udev reload
 * plus `systemctl --user enable --now ydotool.service` (docs/06-SETUP-GUIDE.md §9).
 */
function ydotool(args) {
  try {
    return execFileSync('ydotool', args, {
      encoding: 'utf8',
      timeout: 20000,
      env: { ...process.env, YDOTOOL_SOCKET: process.env.YDOTOOL_SOCKET || `${process.env.XDG_RUNTIME_DIR || '/run/user/' + process.getuid()}/.ydotool_socket` },
    });
  } catch (err) {
    const detail = (err.stderr || err.message || '').toString().trim();
    if (/ENOENT|not found/i.test(detail)) {
      throw new Error('ydotool is not installed — desktop input needs it on Wayland (pacman -S ydotool)');
    }
    throw new Error(`ydotool ${args[0]} failed: ${detail} — is ydotoold running? (systemctl --user status ydotool)`);
  }
}

/** Click at absolute screen coordinates. */
async function desktopClick(x, y) {
  const cx = Math.round(x);
  const cy = Math.round(y);
  if (IS_WIN) {
    const script = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class M {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, UIntPtr e);
}
"@
[M]::SetCursorPos(${cx}, ${cy})
Start-Sleep -Milliseconds 120
[M]::mouse_event(2, 0, 0, 0, [UIntPtr]::Zero)  # LEFTDOWN
[M]::mouse_event(4, 0, 0, 0, [UIntPtr]::Zero)  # LEFTUP
"clicked"
`;
    execSync('powershell -NoProfile -NonInteractive -Command -', { input: script, encoding: 'utf8' });
  } else {
    ydotool(['mousemove', '--absolute', '-x', String(cx), '-y', String(cy)]);
    await new Promise(r => setTimeout(r, 120));
    ydotool(['click', '0xC0']); // 0x40 left | 0x80 release => press+release
  }
  return { clicked: { x: cx, y: cy } };
}

// SendKeys-style tokens the planner emits, mapped to Linux input-event keycodes
// (linux/input-event-codes.h) for `ydotool key`.
const KEY_TOKENS = {
  ENTER: 28, TAB: 15, ESC: 1, ESCAPE: 1, BACKSPACE: 14, BS: 14, DEL: 111, DELETE: 111,
  HOME: 102, END: 107, PGUP: 104, PGDN: 109, UP: 103, DOWN: 108, LEFT: 105, RIGHT: 106,
  SPACE: 57,
};

/** Text for SendKeys that types every character as it is: without this, "~" presses Enter and "^" holds Ctrl */
const sendKeysText = text => text.replace(/[+^%~(){}[\]]/g, '{$&}').replace(/\r?\n/g, '{ENTER}');

/** Type text into the focused window. On Linux, tokens such as {ENTER} and {TAB} press that key. */
async function desktopType(text) {
  const raw = String(text || '');
  if (IS_WIN) {
    // Base64 keeps quotes in the text from ending the PowerShell string, and accents intact
    const keys = Buffer.from(sendKeysText(raw)).toString('base64');
    const script = `
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.SendKeys]::SendWait([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${keys}')))
"typed"
`;
    execSync('powershell -NoProfile -NonInteractive -Command -', { input: script, encoding: 'utf8' });
    return { typed: text };
  }

  // Split on {TOKEN} so literal runs go through `ydotool type` and recognised
  // tokens become discrete key events.
  for (const part of raw.split(/(\{[A-Za-z]+\})/).filter(Boolean)) {
    const token = part.match(/^\{([A-Za-z]+)\}$/);
    const code = token && KEY_TOKENS[token[1].toUpperCase()];
    if (code) {
      ydotool(['key', `${code}:1`, `${code}:0`]);
    } else {
      ydotool(['type', '--key-delay', '12', '--', part]);
    }
  }
  return { typed: text };
}

// ── Files ───────────────────────────────────────────────────────────────────

/** Create a file. Replacing one that exists needs approval, also if it appeared after the plan was checked. */
async function createFile(filePath, content = '', approved = false) {
  const resolved = resolveSafePath(filePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  try {
    fs.writeFileSync(resolved, content, { flag: approved ? 'w' : 'wx' });
  } catch (err) {
    if (err.code === 'EEXIST') throw new NeedsApproval(`Replace ${resolved}`, 'it replaces a file that already exists');
    throw err;
  }
  return { created: resolved };
}

/** Delete a file/folder (ALWAYS irreversible tier — enforced by classifier). */
async function deleteFile(filePath) {
  const resolved = deletablePath(filePath);
  if (!fs.existsSync(resolved)) throw new Error(`not found: ${resolved}`);
  const stat = fs.statSync(resolved);
  if (stat.isDirectory()) fs.rmSync(resolved, { recursive: true, force: true });
  else fs.rmSync(resolved, { force: true });
  return { deleted: resolved };
}

const actions = { takeScreenshot, readScreen, openApp, desktopClick, desktopType, createFile, deleteFile };

// Mock mode must never touch the machine, even if a step slips past the faked actions
if (require('../../config').MOCK) {
  for (const name of Object.keys(actions)) {
    actions[name] = async () => { throw new Error(`${name} is disabled in mock mode`); };
  }
}

module.exports = { ...actions, sendKeysText };
