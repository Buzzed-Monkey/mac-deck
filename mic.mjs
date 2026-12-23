// Push-to-talk from the phone: starts the key-pressing helper and keeps its hold file fresh.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';

export const micApp = (home) => path.join(home, 'Claude Deck Mic.app');

const MESSAGES = {
  'no-access': 'On the Mac, allow "Claude Deck Mic" in System Settings, Privacy & Security, Accessibility. Then try again.',
  'no-tab': 'Not available: this session is not in the Mac\'s Terminal app.',
  'lost-focus': 'Stopped: that Terminal tab is no longer in front on the Mac.',
};

const exec = (cmd, args) => new Promise((resolve, reject) => {
  execFile(cmd, args, { timeout: 8000 }, (err, out) => (err ? reject(err) : resolve(out)));
});

// `open` makes the helper its own app for macOS permissions; run directly, it would count as node.
const launchHelper = (home) => (args) => exec('open', ['-n', '-g', '-a', micApp(home), '--args', ...args]);
const findTty = async (pid) => (await exec('ps', ['-o', 'tty=', '-p', String(pid)])).trim();

export function createMic({ home, launch = launchHelper(home), ttyOf = findTty, waitMs = 8000 }) {
  const dir = path.join(home, 'mic');
  let held = null; // { press, sessionId, file }

  const fileFor = (press) => path.join(dir, press);

  function stop(press) {
    if (!held || (press && held.press !== press)) return;
    fs.rmSync(held.file, { force: true });
    held = null;
  }

  function status(file) {
    try { return fs.readFileSync(`${file}.status`, 'utf8'); } catch { return ''; }
  }

  async function begin(action, press, sessionId, pid) {
    stop();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = fileFor(press);
    fs.writeFileSync(file, '');
    held = { press, sessionId, file };
    const tty = pid ? await ttyOf(pid) : '';
    if (!/^ttys\d+$/.test(tty)) {
      stop(press);
      return { error: MESSAGES['no-tab'] };
    }
    await launch([action, `/dev/${tty}`, file]);
    const wanted = action === 'hold' ? 'listening' : 'done';
    for (const end = Date.now() + waitMs; Date.now() < end;) {
      const state = status(file);
      if (state === wanted || state === 'done') return { state };
      if (state) {
        stop(press);
        return { error: MESSAGES[state] || state };
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    stop(press);
    return { error: 'The Mac did not respond. Look for a permission window on its screen.' };
  }

  // The phone calls this every second while the button is down.
  function keep(press) {
    if (!held || held.press !== press) return { error: 'Stopped.' };
    const state = status(held.file);
    if (state && state !== 'listening') {
      stop(press);
      return { error: MESSAGES[state] || 'Stopped.' };
    }
    const now = new Date();
    fs.utimesSync(held.file, now, now);
    return { state: state || 'starting' };
  }

  return { begin, keep, stop, stopSession: (id) => { if (held && held.sessionId === id) stop(); } };
}
