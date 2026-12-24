// Starting and closing Claude sessions on this Mac for the phone.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

const exec = (cmd, args) => new Promise((resolve, reject) => {
  execFile(cmd, args, { timeout: 8000 }, (err) => (err ? reject(err) : resolve()));
});
// Opening a file needs no macOS permission, unlike scripting Terminal.
const openTerminal = (file) => exec('open', ['-g', '-a', 'Terminal', file]);
const stopBackground = (id) => exec('claude', ['stop', id]);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const quote = (s) => `'${s.replace(/'/g, "'\\''")}'`;

export function createSessions({ home, claudeJson = path.join(process.env.CLAUDE_CONFIG_DIR || os.homedir(), '.claude.json'),
  open = openTerminal, stop = stopBackground, waitMs = 5000 }) {
  const dir = path.join(home, 'new');
  fs.rmSync(dir, { recursive: true, force: true }); // left by a crash

  const config = () => { try { return JSON.parse(fs.readFileSync(claudeJson, 'utf8')); } catch { return {}; } };

  // Only folders already trusted in Claude: in others it opens on a trust question the phone cannot show.
  function folders() {
    const projects = config().projects || {};
    const trusted = (cwd) => Boolean(projects[cwd] && projects[cwd].hasTrustDialogAccepted)
      || (path.dirname(cwd) !== cwd && trusted(path.dirname(cwd)));
    return Object.keys(projects).filter((cwd) => path.isAbsolute(cwd) && !/[\u0000-\u001f]/.test(cwd)
      && !cwd.startsWith('/private/tmp/') && trusted(cwd) && fs.existsSync(cwd)).sort();
  }

  async function start(cwd) {
    if (!folders().includes(cwd)) return null;
    const id = crypto.randomUUID();
    const file = path.join(dir, `${id}.command`);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, `#!/bin/zsh\nrm -f "$0"\ncd ${quote(cwd)} && exec claude --session-id ${id}\n`, { mode: 0o700 });
    await open(file);
    return id;
  }

  // The conversation is kept: `claude --resume` finds it.
  async function close({ kind, id, pid }) {
    if (kind === 'background') await stop(String(id));
    else if (Number.isInteger(pid) && pid > 1) {
      process.kill(pid, 'SIGTERM');
      for (const end = Date.now() + waitMs; alive(pid);) {
        if (Date.now() > end) return { error: 'Still closing. Check it on the Mac.' };
        await new Promise((r) => setTimeout(r, 50));
      }
    } else return { error: 'This session is not running.' };
    return { ok: true };
  }

  const skillUses = (name) => { const u = (config().skillUsage || {})[name]; return (u && u.usageCount) || 0; };
  return { folders, start, close, skillUses };
}
