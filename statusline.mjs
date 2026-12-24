// Status line command: save limits and context for Claude Deck, print a short summary on the Mac.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let line = '5h -- | 7d --';
try {
  const input = JSON.parse(fs.readFileSync(0, 'utf8'));
  const pct = (w) => (w && Number.isFinite(w.used_percentage) ? `${Math.round(w.used_percentage)}%` : '--');
  const limits = input.rate_limits || {};
  line = `5h ${pct(limits.five_hour)} | 7d ${pct(limits.seven_day)}`;
  if (/^[A-Za-z0-9_-]{1,80}$/.test(input.session_id)) {
    const home = process.env.DECK_HOME || path.join(os.homedir(), '.claude-deck');
    const dir = path.join(home, 'status');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, `${input.session_id}.json`);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({
      rate_limits: input.rate_limits, context_window: input.context_window, model: input.model && input.model.id, savedAt: Date.now(),
    }), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }
} catch { /* a status line must never fail loudly */ }
console.log(line);
