// Dictation from the phone: its recording becomes text on this Mac. Text and mode switches go to a session's Terminal tab.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';

export const sendApp = (home) => path.join(home, 'Mac Deck Send.app');
export const transcriber = (home) => path.join(home, 'transcribe');
export const LOCALES = { en: 'en-US', fr: 'fr-FR' };

const MESSAGES = {
  'no-access': 'On the Mac, allow "Mac Deck Send" to control Terminal in System Settings, Privacy & Security, Automation.',
  'no-tab': 'Not available: this session is not in the Mac\'s Terminal app.',
  cancelled: 'Not sent: Claude just asked something.',
  'no-mode': 'The mode is not visible in that Terminal window.',
};

const exec = (cmd, args, timeout = 8000) => new Promise((resolve, reject) => {
  execFile(cmd, args, { timeout }, (err, out) => (err ? reject(err) : resolve(out)));
});

// `open` makes the helper its own app for macOS permissions; run directly, it would count as node.
const launchHelper = (home) => (args) => exec('open', ['-n', '-g', '-a', sendApp(home), '--args', ...args]);
const psOf = (pid) => exec('ps', ['-o', 'tty=,stat=', '-p', String(pid)]);
// The first use of a language may have to download its model.
const runTranscriber = (home) => (locale, file) => exec(transcriber(home), [locale, file], 90000);

// Control characters could end the paste early and press keys of their own.
export const cleanText = (text) => text.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, ' ').trim();

export function createVoice({ home, launch = launchHelper(home), ps = psOf, recognise = runTranscriber(home), waitMs = 20000 }) {
  const dir = path.join(home, 'voice');
  fs.rmSync(dir, { recursive: true, force: true }); // left by a crash
  const sending = new Map(); // sessionId -> { file, cancelled }

  async function withFile(content, use) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, crypto.randomUUID());
    fs.writeFileSync(file, content, { mode: 0o600 });
    try { return await use(file); } finally {
      fs.rmSync(file, { force: true });
      fs.rmSync(`${file}.status`, { force: true });
    }
  }

  const transcribe = (wav, lang) => withFile(wav, async (file) => {
    try {
      return { text: (await recognise(LOCALES[lang], file)).trim() };
    } catch (e) {
      // install leaves the transcriber out when it cannot compile it.
      if (e.code === 'ENOENT') return { error: 'Dictation not available: needs macOS 26 or later.' };
      throw e;
    }
  });

  // action: 'send', 'model' (confirms Claude's question about switching) or 'mode' (text is the mode, empty to read it).
  async function send(sessionId, pid, text, action = 'send') {
    if (sending.has(sessionId)) return { error: 'Still sending the last message.' };
    const job = {};
    sending.set(sessionId, job); // before any await, so that cancel and a second send find it
    try {
      const [tty, stat] = pid ? (await ps(pid)).trim().split(/\s+/) : [];
      if (job.cancelled) return { error: MESSAGES.cancelled };
      if (!/^ttys\d+$/.test(tty)) return { error: MESSAGES['no-tab'] };
      // "+" is the foreground program. Without it a shell has the tab, and would run the text as a command.
      if (!stat.includes('+')) return { error: 'Not sent: Claude is suspended in that tab.' };
      return await withFile(text, async (file) => {
        job.file = file;
        await launch([`/dev/${tty}`, file, action]);
        for (const end = Date.now() + waitMs; Date.now() < end;) {
          let state = '';
          try { state = fs.readFileSync(`${file}.status`, 'utf8'); } catch { /* not finished */ }
          if (state.startsWith('mode:')) return { ok: true, mode: state.slice(5) };
          if (state) return state === 'done' ? { ok: true } : { error: MESSAGES[state] || state };
          await new Promise((r) => setTimeout(r, 40));
        }
        return { error: 'Not sent. Look for a permission window on the Mac, allow it, then send again.' };
      });
    } finally {
      sending.delete(sessionId);
    }
  }

  const cancel = (sessionId) => {
    const job = sending.get(sessionId);
    if (!job) return;
    job.cancelled = true; // not launched yet
    if (job.file) fs.rmSync(job.file, { force: true }); // launched: the helper types nothing without it
  };
  return { transcribe, send, cancel };
}
