// Mac Deck: buttons on the phone that do things on this Mac. The phone only names a button;
// what the button does comes from mac-deck.json, or from the Mac's own list of Apple Shortcuts.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const keysApp = (home) => path.join(home, 'Mac Deck Keys.app');
const CONFIG = fileURLToPath(new URL('./mac-deck.json', import.meta.url));
const FLAGS = { shift: 0x20000, ctrl: 0x40000, alt: 0x80000, cmd: 0x100000 };
// Only keys in the same place on QWERTY and AZERTY keyboards.
const KEYS = { c: 8, v: 9, x: 7, f: 3, t: 17, s: 1, n: 45, r: 15, 3: 20, 4: 21, 5: 23, space: 49, tab: 48, escape: 53, return: 36, left: 123, right: 124, down: 125, up: 126 };
const MEDIA = { playpause: 16, next: 17, previous: 18 };
const NO_ACCESS = 'On the Mac, allow "Mac Deck Keys" in System Settings, Privacy & Security, Accessibility. Then tap again.';
const OPENABLE = /^(https?:\/\/|~\/|\/)/;
const ACTIONS = ['app', 'open', 'project', 'keys', 'do'];

const run = (cmd, args) => new Promise((resolve, reject) => {
  execFile(cmd, args, { timeout: 8000 }, (err, out) => (err ? reject(err) : resolve(out)));
});
const expand = (p) => p.replace(/^~(?=\/|$)/, os.homedir());

export function keyArgs(combo) {
  const parts = String(combo).split('+');
  const key = parts.pop();
  if (!Object.hasOwn(KEYS, key) || !parts.every((p) => Object.hasOwn(FLAGS, p))) throw new Error(`unknown keys: ${combo}`);
  return ['keys', String(parts.reduce((sum, p) => sum | FLAGS[p], 0)), String(KEYS[key])];
}

// V8 gives no position for some mistakes, a trailing comma in a list among them. So: the first
// line at which the text stops being merely unfinished.
function badLine(text) {
  const lines = text.split('\n');
  const at = lines.findIndex((_, i) => {
    const head = lines.slice(0, i + 1).join('\n');
    try { JSON.parse(head); } catch (e) { return !e.message.includes('end of JSON input') && !e.message.includes(`at position ${head.length}`); }
    return false;
  });
  return at < 0 ? lines.length : at + 1;
}

// Throws what is wrong with the config, in words for the phone.
function check(c) {
  if (!c || typeof c !== 'object' || Array.isArray(c)) throw new Error('must hold an object');
  for (const section of ['snip', 'apps', 'buttons']) {
    const list = c[section] ?? [];
    if (!Array.isArray(list)) throw new Error(`${section} must be a list`);
    const seen = new Set();
    for (const [i, b] of list.entries()) {
      const label = section === 'apps' ? b : b?.label;
      if (typeof label !== 'string' || !label) throw new Error(`${section} entry ${i + 1} has no label`);
      if (seen.has(label)) throw new Error(`${section} has two "${label}"`);
      seen.add(label);
      if (section === 'apps') continue;
      const where = `${section} "${label}"`;
      const [action, ...more] = Object.keys(b.run || {});
      if (!ACTIONS.includes(action) || more.length) throw new Error(`${where} needs one run action: ${ACTIONS.join(', ')}`);
      const value = b.run[action];
      if (typeof value !== 'string' || !value) throw new Error(`${where}: ${action} must be text`);
      if (action === 'open' && !OPENABLE.test(value)) throw new Error(`${where}: open must start with http://, https://, ~/ or /`);
      if (action === 'do' && value !== 'lock' && value !== 'sleep') throw new Error(`${where}: do must be lock or sleep`);
      if (action === 'keys') {
        try { keyArgs(value); } catch (e) { throw new Error(`${where}: ${e.message}`); }
      }
    }
  }
}

export function createMac({ home, configFile = CONFIG, exec = run, waitMs = 5000 }) {
  let micBefore = 50;
  let shortcutsAt = 0;
  let shortcuts = [];

  // The buttons, or { error } when the file has a mistake.
  function config() {
    const wrong = (what) => ({ error: `${path.basename(configFile)}: ${what}` });
    let text;
    let c;
    try { text = fs.readFileSync(configFile, 'utf8'); } catch { return wrong('cannot be read'); }
    try { c = JSON.parse(text); } catch { return wrong(`not valid JSON near line ${badLine(text)}`); }
    try { check(c); } catch (e) { return wrong(e.message); }
    const named = (section) => (c[section] || []).map((b) => ({ ...b, id: `${section}/${b.label}` }));
    return { snip: named('snip'), apps: (c.apps || []).map((label) => ({ id: `apps/${label}`, label, run: { app: label } })), buttons: named('buttons') };
  }

  async function appleShortcuts() {
    if (Date.now() - shortcutsAt > 30000) {
      shortcutsAt = Date.now();
      shortcuts = (await exec('shortcuts', ['list']).catch(() => '')).split('\n').filter(Boolean);
    }
    return shortcuts;
  }

  async function sound() {
    const text = await exec('osascript', ['-e', 'get volume settings']).catch(() => '');
    const number = (name) => { const m = new RegExp(`${name} volume:(\\d+)`).exec(text); return m ? Number(m[1]) : null; };
    const mic = number('input');
    if (mic) micBefore = mic;
    return { volume: number('output'), muted: /output muted:true/.test(text), micOff: mic === 0 };
  }

  async function state() {
    const [now, names] = await Promise.all([sound(), appleShortcuts()]);
    const shown = (list) => list.map(({ run: _, ...b }) => b);
    const c = config();
    if (c.error) return c;
    return { ...now,snip: shown(c.snip), apps: shown(c.apps), buttons: shown(c.buttons), shortcuts: names };
  }

  // Through `open`, so macOS asks about this app and not about node.
  async function press(args) {
    const file = path.join(home, `keys-${crypto.randomUUID()}`);
    try {
      await exec('open', ['-n', '-g', '-a', keysApp(home), '--args', ...args, file]);
      for (const end = Date.now() + waitMs; Date.now() < end;) {
        if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8') === 'done' ? { ok: true } : { error: NO_ACCESS };
        await new Promise((r) => setTimeout(r, 40));
      }
      return { error: NO_ACCESS };
    } finally {
      fs.rmSync(file, { force: true });
    }
  }

  const volume = (what) => exec('osascript', ['-e', `set volume ${what}`]);

  async function act({ app, open, project, keys, do: action }) {
    if (app) await exec('open', ['-a', app]);
    else if (project) await exec('open', ['-a', 'Visual Studio Code', expand(project)]);
    else if (open && OPENABLE.test(open))await exec('open', [expand(open)]);
    else if (keys) return press(keyArgs(keys));
    else if (action === 'lock') await exec('pmset', ['displaysleepnow']); // locks too when macOS asks for the password at once
    else if (action === 'sleep') await exec('pmset', ['sleepnow']);
    else throw new Error('this button does nothing');
    return { ok: true };
  }

  // Null when there is no such button.
  async function tap(id, value) {
    if (id === 'volume') {
      if (!Number.isInteger(value) || value < 0 || value > 100) return null;
      await volume(`output volume ${value} without output muted`);
    } else if (id === 'mute') await volume(`${(await sound()).muted ? 'without' : 'with'} output muted`);
    else if (id === 'mic') await volume(`input volume ${(await sound()).micOff ? micBefore : 0}`);
    else if (typeof id === 'string' && id.startsWith('media/') && Object.hasOwn(MEDIA, id.slice(6))) return press(['media', String(MEDIA[id.slice(6)])]);
    else if (typeof id === 'string' && id.startsWith('shortcut/')) {
      const name = id.slice(9);
      if (!(await appleShortcuts()).includes(name)) return null;
      // Not awaited: a shortcut may wait for an answer on the Mac.
      execFile('shortcuts', ['run', name], (e) => { if (e) console.error('shortcut:', e.message); });
      return { ok: true };
    } else {
      const c = config();
      if (c.error) return c;
      const button = [...c.snip, ...c.apps, ...c.buttons].find((b) => b.id === id);
      if (!button) return null;
      try { return await act(button.run); } catch (e) {
        console.error('mac deck:', e.message);
        return { error: `${button.label} did not work on the Mac.` };
      }
    }
    return { ok: true, ...await sound() };
  }

  // The app's own icon as PNG, or null.
  async function icon(name) {
    if (!config().apps?.some((a) => a.label === name)) return null;
    const file = path.join(home, 'icons', `${encodeURIComponent(name)}.png`);
    if (!fs.existsSync(file)) {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      await exec(path.join(keysApp(home), 'Contents', 'MacOS', 'keys'), ['icon', name, file]).catch(() => {});
    }
    return fs.existsSync(file) ? fs.readFileSync(file) : null;
  }

  return { state, tap, icon };
}
