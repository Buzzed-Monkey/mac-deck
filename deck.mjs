// node deck.mjs install | uninstall | open [claude] | wifi '<public key>' | wifi off
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { HOME, PORT, loadKey, usbSerial } from './server.mjs';
import { sendApp, transcriber } from './voice.mjs';
import { keysApp } from './mac.mjs';
import { SSH_PORT, sshDir, wifiDevice, writeWifi } from './wifi.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const LABEL = 'com.mac-deck';
const SSH_LABEL = 'com.mac-deck.ssh';
const HOOK_SCRIPT = path.join(ROOT, 'hook.mjs');
const STATUS_SCRIPT = path.join(ROOT, 'statusline.mjs');
const PHONE_SETTING = 'stay_on_while_plugged_in';

const command = (script) => `"${process.execPath}" "${script}"`;
const ours = (entry, script) => Boolean(entry && typeof entry.command === 'string' && entry.command.includes(script));

export function addToSettings(settings) {
  const next = structuredClone(settings);
  if (next.statusLine && !ours(next.statusLine, STATUS_SCRIPT)) {
    throw new Error('settings.json already has a different statusLine. Remove it (or chain statusline.mjs into it), then run install again.');
  }
  next.statusLine = { type: 'command', command: command(STATUS_SCRIPT) };
  next.hooks = next.hooks || {};
  const hook = { type: 'command', command: command(HOOK_SCRIPT), timeout: 43200 };
  let found = false;
  // Our first entry is brought up to date, as node may have moved. Any further one is dropped.
  const groups = (next.hooks.PermissionRequest || []).filter((g) => {
    const before = g.hooks || [];
    const after = before.filter((h) => {
      if (!ours(h, HOOK_SCRIPT)) return true;
      if (found) return false;
      found = true;
      Object.assign(h, hook);
      return true;
    });
    if (after.length === before.length) return true;
    g.hooks = after;
    return after.length > 0;
  });
  if (!found) groups.push({ hooks: [hook] });
  next.hooks.PermissionRequest = groups;
  return next;
}

export function removeFromSettings(settings) {
  const next = structuredClone(settings);
  if (ours(next.statusLine, STATUS_SCRIPT)) delete next.statusLine;
  const groups = next.hooks && next.hooks.PermissionRequest;
  if (groups) {
    const kept = groups
      .map((g) => ({ ...g, hooks: (g.hooks || []).filter((h) => !ours(h, HOOK_SCRIPT)) }))
      .filter((g) => g.hooks.length);
    if (kept.length) next.hooks.PermissionRequest = kept;
    else delete next.hooks.PermissionRequest;
  }
  if (next.hooks && !Object.keys(next.hooks).length) delete next.hooks;
  return next;
}

function readJson(file) {
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
}

// Write through a symlinked settings file and keep its permissions.
function writeText(file, text) {
  const exists = fs.existsSync(file);
  const target = exists ? fs.realpathSync(file) : file;
  const tmp = `${target}.${process.pid}.tmp`;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  if (exists) fs.chmodSync(tmp, fs.statSync(target).mode & 0o777);
  fs.renameSync(tmp, target);
}

const json = (value) => `${JSON.stringify(value, null, 2)}\n`;

export function installSettings(file, home) {
  const next = addToSettings(readJson(file)); // throws before anything is written
  const backup = path.join(home, 'settings.backup.json');
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  if (fs.existsSync(file) && !fs.existsSync(backup)) fs.copyFileSync(file, backup);
  writeText(file, json(next));
}

export function uninstallSettings(file, home) {
  if (!fs.existsSync(file)) return;
  const next = removeFromSettings(readJson(file));
  const backup = path.join(home, 'settings.backup.json');
  if (fs.existsSync(backup)) {
    // Nothing else changed since install: put the original bytes back.
    const same = isDeepStrictEqual(next, removeFromSettings(readJson(backup)));
    writeText(file, same ? fs.readFileSync(backup, 'utf8') : json(next));
    fs.renameSync(backup, path.join(home, 'settings.backup.previous.json'));
  } else if (isDeepStrictEqual(next, {})) {
    fs.rmSync(file);
  } else {
    writeText(file, json(next));
  }
}

const settingsFile = () => path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'settings.json');
const plistFile = (label = LABEL) => path.join(os.homedir(), 'Library', 'LaunchAgents', `${label}.plist`);

// The folder of the command in the PATH of the shell running install.
function commandDir(name) {
  return (process.env.PATH || '').split(':').filter(path.isAbsolute).find((dir) => {
    try {
      const file = path.join(dir, name);
      fs.accessSync(file, fs.constants.X_OK);
      return fs.statSync(file).isFile();
    } catch {
      return false;
    }
  });
}

export function plist(label, args, logName) {
  const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const log = path.join(HOME, logName);
  // The server runs claude and adb by name, and an npm-installed claude needs node too.
  const found = label === LABEL ? [commandDir('claude'), commandDir('adb'), path.dirname(process.execPath)].filter(Boolean) : [];
  const defaults = ['/opt/homebrew/bin', path.join(os.homedir(), '.local', 'bin'), '/usr/local/bin', '/usr/bin', '/bin'];
  const PATH = [...new Set([...found, ...defaults])].join(':');
  // launchd does not see the shell that ran install, so the server's settings are written here.
  const settings = label === LABEL ? ['DECK_PORT', 'DECK_HOME', 'CLAUDE_CONFIG_DIR', 'DECK_NO_ADB'] : [];
  const env = [['PATH', PATH], ...settings.filter((k) => process.env[k]).map((k) => [k, process.env[k]])];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((a) => `    <string>${xml(a)}</string>`).join('\n')}
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
  <key>EnvironmentVariables</key>
  <dict>${env.map(([k, v]) => `<key>${k}</key><string>${xml(v)}</string>`).join('')}</dict>
</dict>
</plist>
`;
}

const run = (cmd, args, timeout = 15000) => execFileSync(cmd, args, { encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'] });

function phone() {
  const serial = usbSerial(run('adb', ['devices']));
  if (!serial) throw new Error('no USB phone found (check the cable and USB debugging)');
  return (...args) => run('adb', ['-s', serial, 'shell', ...args]).trim();
}

function bootout(label = LABEL) {
  try { run('launchctl', ['bootout', `gui/${process.getuid()}/${label}`]); } catch { /* not loaded */ }
}

function startAgent(label, args, logName) {
  writeText(plistFile(label), plist(label, args, logName));
  bootout(label);
  for (let attempt = 1; ; attempt += 1) {
    try {
      run('launchctl', ['bootstrap', `gui/${process.getuid()}`, plistFile(label)]);
      return;
    } catch (e) {
      // bootout finishes in the background, so an immediate bootstrap can fail.
      if (attempt === 5) throw e;
      execFileSync('sleep', ['1']);
    }
  }
}

// sshd's open connections outlive the listener, so a removed key would keep its access.
function stopSsh() {
  bootout(SSH_LABEL);
  let pids = '';
  try { pids = run('lsof', ['-nP', '-t', '-a', '-c', 'sshd', `-iTCP:${SSH_PORT}`]); } catch { /* none open */ }
  for (const pid of pids.split('\n').filter(Boolean)) {
    try { process.kill(Number(pid)); } catch { /* already gone */ }
  }
}

function wifiOff() {
  stopSsh();
  fs.rmSync(plistFile(SSH_LABEL), { force: true });
  fs.rmSync(sshDir(HOME), { recursive: true, force: true });
}

function wifi() {
  const publicKey = process.argv[3];
  if (publicKey === 'off') {
    wifiOff();
    console.log('Wi-Fi access removed; the phone works over USB again');
    return;
  }
  const device = wifiDevice(run('/usr/sbin/networksetup', ['-listallhardwareports']));
  if (!device) throw new Error('this Mac has no Wi-Fi port');
  const home = (os.networkInterfaces()[device] || []).find((a) => a.family === 'IPv4');
  if (!home) throw new Error(`this Mac is not on Wi-Fi (${device} has no address)`);
  const network = `${home.address.replace(/\.\d+$/, '')}.0/24`;
  const config = writeWifi({
    home: HOME, address: home.address, cidr: network, user: os.userInfo().username, port: PORT, publicKey,
  });
  const hostKey = path.join(sshDir(HOME), 'host_key');
  if (!fs.existsSync(hostKey)) run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'mac-deck', '-f', hostKey]);
  run('/usr/sbin/sshd', ['-t', '-f', config]);
  stopSsh();
  startAgent(SSH_LABEL, ['/usr/sbin/sshd', '-D', '-e', '-f', config], 'ssh.log');
  console.log(`Accepting the phone's key on ${home.address}:${SSH_PORT}, from ${network} only`);
  console.log(run('ssh-keygen', ['-l', '-f', `${hostKey}.pub`]).trim());
}

const SEND_ID = 'com.mac-deck.send';
const KEYS_ID = 'com.mac-deck.keys';

export function buildVoice(home = HOME, exec = run) {
  try {
    exec('swiftc', ['-O', '-parse-as-library', '-o', transcriber(home), path.join(ROOT, 'transcribe.swift')], 120000);
  } catch (e) {
    // Only dictation needs this one, so install carries on without it.
    const lines = String(e.stderr || '').split('\n');
    const reason = lines.find((l) => l.includes('error:')) || e.message.split('\n')[0];
    console.log(`Dictation not available: needs macOS 26 or later (${reason})`);
  }
  // Built only when missing: a rebuilt app has a new signature and would lose its macOS permission.
  const app = sendApp(home);
  if (fs.existsSync(app)) return;
  exec('osacompile', ['-l', 'JavaScript', '-o', app, path.join(ROOT, 'send-helper.js')]);
  const info = path.join(app, 'Contents', 'Info.plist');
  exec('plutil', ['-replace', 'CFBundleIdentifier', '-string', SEND_ID, info]);
  exec('plutil', ['-replace', 'LSUIElement', '-bool', 'true', info]);
  exec('codesign', ['--force', '--sign', '-', app]);
  console.log(`Built ${app}`);
}

// Like the app above, built only when missing.
function buildKeys() {
  const app = keysApp(HOME);
  if (fs.existsSync(app)) return;
  const dir = path.join(app, 'Contents', 'MacOS');
  fs.mkdirSync(dir, { recursive: true });
  try {
    run('swiftc', ['-O', '-o', path.join(dir, 'keys'), path.join(ROOT, 'mac-helper.swift')], 120000);
    const info = path.join(app, 'Contents', 'Info.plist');
    fs.writeFileSync(info, json({ CFBundleIdentifier: KEYS_ID, CFBundleName: 'Mac Deck Keys', CFBundleExecutable: 'keys', CFBundlePackageType: 'APPL', LSUIElement: true }));
    run('plutil', ['-convert', 'xml1', info]);
    run('codesign', ['--force', '--sign', '-', app]);
  } catch (e) {
    fs.rmSync(app, { recursive: true, force: true });
    throw e;
  }
  console.log(`Built ${app}`);
}

function removeKeys() {
  if (!fs.existsSync(keysApp(HOME))) return;
  for (const service of ['Accessibility', 'PostEvent']) try { run('tccutil', ['reset', service, KEYS_ID]); } catch { /* never granted */ }
  fs.rmSync(keysApp(HOME), { recursive: true, force: true });
  fs.rmSync(path.join(HOME, 'icons'), { recursive: true, force: true });
}

function removeVoice() {
  fs.rmSync(transcriber(HOME), { force: true });
  if (!fs.existsSync(sendApp(HOME))) return;
  try { run('tccutil', ['reset', 'AppleEvents', SEND_ID]); } catch { /* never granted */ }
  fs.rmSync(sendApp(HOME), { recursive: true, force: true });
  console.log('Removed the dictation helper and its permission');
}

function install() {
  loadKey(HOME);
  buildVoice();
  buildKeys();
  installSettings(settingsFile(), HOME);
  console.log(`Added the status line and permission hook to ${settingsFile()}`);
  for (const name of ['claude', 'adb']) {
    if (!commandDir(name)) console.log(`${name} not found on PATH: run install again once it is, or the server may not be able to run it.`);
  }
  startAgent(LABEL, [process.execPath, path.join(ROOT, 'server.mjs')], 'server.log');
  console.log(`Server started (${LABEL}), log in ${path.join(HOME, 'server.log')}`);
  try {
    const shell = phone();
    const saved = path.join(HOME, 'phone.json');
    if (!fs.existsSync(saved)) {
      fs.writeFileSync(saved, json({ [PHONE_SETTING]: shell('settings', 'get', 'global', PHONE_SETTING) }));
    }
    shell('settings', 'put', 'global', PHONE_SETTING, '3');
    console.log('Phone will stay awake while charging. Now run: node deck.mjs open');
  } catch (e) {
    console.log(`Phone not set up: ${e.message}. Run install again once it is connected.`);
  }
}

function uninstall() {
  uninstallSettings(settingsFile(), HOME);
  console.log(`Removed our entries from ${settingsFile()}`);
  bootout();
  fs.rmSync(plistFile(), { force: true });
  wifiOff();
  removeVoice();
  removeKeys();
  console.log('Server stopped');
  const saved = path.join(HOME, 'phone.json');
  if (!fs.existsSync(saved)) return;
  try {
    const value = String(readJson(saved)[PHONE_SETTING]);
    const shell = phone();
    if (/^\d+$/.test(value)) shell('settings', 'put', 'global', PHONE_SETTING, value);
    else shell('settings', 'delete', 'global', PHONE_SETTING);
    fs.rmSync(saved);
    console.log('Phone setting restored');
  } catch (e) {
    console.log(`Phone setting not restored: ${e.message}. Run uninstall again once it is connected.`);
  }
}

function open() {
  const claude = process.argv[3] === 'claude';
  const url = `http://localhost:${PORT}${claude ? '/claude' : `/pair?k=${loadKey(HOME)}`}`;
  const serial = usbSerial(run('adb', ['devices']));
  // Already open on the phone means its Wi-Fi tunnel is up.
  const hex = PORT.toString(16).toUpperCase().padStart(4, '0');
  const taken = serial && new RegExp(`:${hex} \\S+ 0A `).test(phone()('cat', '/proc/net/tcp', '/proc/net/tcp6'));
  if (serial && !taken) run('adb', ['-s', serial, 'reverse', `tcp:${PORT}`, `tcp:${PORT}`]);
  phone()('am', 'start', '-a', 'android.intent.action.VIEW', '-d', `'${url}'`,
    '--es', 'com.android.browser.application_id', 'com.mac-deck', // reuse our tab instead of adding one
    'com.android.chrome');
  console.log(`Opened ${claude ? 'Claude sessions' : 'Mac Deck'} on the phone`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const action = { install, uninstall, open, wifi }[process.argv[2]];
  if (!action) {
    console.log('usage: node deck.mjs install | uninstall | open [claude] | wifi "<public key>" | wifi off');
    process.exitCode = 1;
  } else {
    action();
  }
}
