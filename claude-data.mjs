// Parsers for Claude Code's on-disk data: pure functions plus thin file reads.
// The transcript format is undocumented, so everything unknown is skipped.
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

export const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const TAIL_BYTES = 1024 * 1024;
const FEED_MAX = 150;
const RUNNING_MS = 10 * 60 * 1000;
const SKIP_USER = /^\s*<(command-|local-command|task-notification)/;

export function clip(text, max) {
  const s = String(text);
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

// 'claude-opus-5-6' becomes 'Opus 5.6' and 'sonnet' becomes 'Sonnet'. Other ids stay as they are.
export function modelName(id) {
  const m = /^(?:claude-)?([a-z]+)(?:-(\d+)(?:-(\d{1,2}))?(?!\d)|$)/.exec(String(id || ''));
  return m ? m[1][0].toUpperCase() + m[1].slice(1) + (m[2] ? ' ' + m[2] : '') + (m[3] ? '.' + m[3] : '') : clip(id || '', 40);
}

// For one-line previews: drop markdown marks and collapse whitespace.
export const oneLine = (s) => clip(String(s).replace(/\*\*|`|^#+ /gm, '').replace(/\s+/g, ' ').trim(), 140);

export function toolSummary(name, input) {
  const i = input && typeof input === 'object' ? input : {};
  const file = i.file_path || i.notebook_path;
  const detail = (file && path.basename(String(file)))
    || i.description || i.command || i.pattern || i.url || i.query
    || (Array.isArray(i.questions) && i.questions[0] && i.questions[0].question)
    || Object.values(i).find((v) => typeof v === 'string') || '';
  return oneLine(detail ? `${name}: ${detail}` : name);
}

function blockText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('\n');
}

// A skill or command that was run, back as it was typed.
function typedCommand(text) {
  const tag = (name) => (new RegExp(`<command-${name}>([\\s\\S]*?)</command-${name}>`).exec(text) || ['', ''])[1].trim();
  return `${tag('name')} ${tag('args')}`.trim();
}

// Claude lists a session's skills at the start and after a compaction (isInitial), then only new ones.
function addSkills(known, { isInitial, names, content }) {
  const skills = new Map(isInitial ? [] : known);
  const lines = String(content || '').split('\n');
  for (const name of Array.isArray(names) ? names : []) {
    const about = lines.find((l) => l.startsWith(`- ${name}: `));
    skills.set(String(name), about ? oneLine(about.slice(String(name).length + 4)) : '');
  }
  return skills;
}

export function parseTranscript(text, known = new Map(), lastModel = '') {
  const items = [];
  const times = [];
  let skills = known;
  let model = lastModel;
  for (const line of text.split('\n')) {
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (o && o.attachment && o.attachment.type === 'skill_listing') skills = addSkills(skills, o.attachment);
    if (!o || (o.type !== 'user' && o.type !== 'assistant') || !o.message) continue;
    const t = Date.parse(o.timestamp) || 0;
    if (t) times.push(t);
    if (o.message.model && o.message.model !== '<synthetic>') model = String(o.message.model);
    if (o.isMeta || o.isCompactSummary) continue;
    const content = o.message.content;
    const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
    if (!Array.isArray(blocks)) continue;
    blocks.forEach((b, n) => {
      if (!b) return;
      let who;
      let body;
      if (b.type === 'text' && typeof b.text === 'string') {
        const marked = o.type === 'user' && SKIP_USER.test(b.text);
        const command = marked && typedCommand(b.text);
        if (marked && !command) return;
        // What Claude writes before using a tool is a note on the way, not its answer.
        who = o.type === 'user' ? 'you' : o.message.stop_reason === 'tool_use' ? 'thinking' : 'claude';
        body = command || b.text.trim();
      } else if (b.type === 'thinking' && typeof b.thinking === 'string') {
        who = 'thinking'; // often saved empty
        body = b.thinking.trim();
      } else if (b.type === 'tool_use') {
        who = 'tool';
        body = toolSummary(String(b.name), b.input);
      } else if (b.type === 'tool_result' && b.is_error) {
        who = 'error';
        body = blockText(b.content).trim();
      }
      if (body) items.push({ key: `${o.uuid || t}:${n}`, t, who, text: clip(body, who === 'error' ? 600 : 4000) });
    });
  }
  return { items: items.slice(-FEED_MAX), times, skills, model };
}

// True once the newest call matching this tool and input, made around `since`, has its result.
export function toolSettled(text, tool, input, since) {
  let id = null;
  const results = new Set();
  for (const line of text.split('\n')) {
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    const blocks = o && o.message && o.message.content;
    if (!Array.isArray(blocks) || !(Date.parse(o.timestamp) >= since - 60000)) continue;
    for (const b of blocks) {
      if (!b) continue;
      if (b.type === 'tool_use' && b.name === tool && isDeepStrictEqual(b.input, input)) id = b.id;
      if (b.type === 'tool_result') results.add(b.tool_use_id);
    }
  }
  return id !== null && results.has(id);
}

export function readTail(file, size = fs.statSync(file).size) {
  const start = Math.max(0, size - TAIL_BYTES);
  const buf = Buffer.alloc(size - start);
  const fd = fs.openSync(file, 'r');
  try {
    const text = buf.toString('utf8', 0, fs.readSync(fd, buf, 0, buf.length, start));
    return start > 0 ? text.slice(text.indexOf('\n') + 1) : text;
  } finally {
    fs.closeSync(fd);
  }
}

const cache = new Map();
const EMPTY = { items: [], times: [], skills: new Map(), model: '' };

// Follows a transcript as it grows. Single lines can be megabytes (images), so a small tail is not enough.
// shortcut: the first read starts at most 32 MB from the end; raise it if huge sessions look cut off.
export function readTranscript(file, firstRead = 32 * TAIL_BYTES) {
  let fd;
  try {
    const { size, ino } = fs.statSync(file);
    let c = cache.get(file);
    if (!c || c.ino !== ino || size < c.end) {
      const end = Math.max(0, size - firstRead);
      c = { ino, end, skip: end > 0, data: EMPTY };
    }
    if (size > c.end) {
      const buf = Buffer.alloc(size - c.end);
      fd = fs.openSync(file, 'r');
      const read = buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, c.end));
      // Take whole lines only; a half-written last line is read again next time.
      const stop = read.lastIndexOf(10) + 1;
      if (stop) {
        const start = c.skip ? read.indexOf(10) + 1 : 0;
        const more = parseTranscript(read.toString('utf8', start, stop), c.data.skills, c.data.model);
        c.data = {
          items: c.data.items.concat(more.items).slice(-FEED_MAX),
          times: c.data.times.concat(more.times).slice(-20000),
          skills: more.skills,
          model: more.model,
        };
        c.end += stop;
        c.skip = false;
      }
    }
    cache.set(file, c);
    return c.data;
  } catch {
    return EMPTY;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

const found = new Map();

export function findTranscript(claudeDir, sessionId) {
  if (!ID_RE.test(sessionId)) return null;
  const root = path.join(claudeDir, 'projects');
  const key = `${root}/${sessionId}`;
  const known = found.get(key);
  if (known && fs.existsSync(known)) return known;
  let dirs;
  try { dirs = fs.readdirSync(root); } catch { return null; }
  for (const dir of dirs) {
    const file = path.join(root, dir, `${sessionId}.jsonl`);
    if (fs.existsSync(file)) {
      found.set(key, file);
      return file;
    }
  }
  return null;
}

export function readSubagents(transcript, parentAlive, now) {
  if (!transcript) return [];
  const dir = path.join(transcript.replace(/\.jsonl$/, ''), 'subagents');
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out = [];
  for (const name of names) {
    const m = /^agent-([A-Za-z0-9_-]{1,80})\.meta\.json$/.exec(name);
    if (!m) continue;
    let meta;
    try { meta = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); } catch { continue; }
    const file = path.join(dir, `agent-${m[1]}.jsonl`);
    let mtime = 0;
    try { mtime = fs.statSync(file).mtimeMs; } catch { /* not written yet */ }
    out.push({
      id: m[1],
      type: String((meta && meta.agentType) || 'agent'),
      description: String((meta && meta.description) || ''),
      model: modelName(meta && meta.model),
      running: Boolean(parentAlive && meta && !meta.finished && now - mtime < RUNNING_MS),
      mtime,
      file,
    });
  }
  return out.sort((a, b) => b.running - a.running || b.mtime - a.mtime);
}

// Counts per minute for the last hour, oldest first.
export function activityCounts(times, now) {
  const counts = new Array(60).fill(0);
  for (const t of times) {
    const ago = Math.floor((now - t) / 60000);
    if (ago >= 0 && ago < 60) counts[59 - ago] += 1;
  }
  return counts;
}

// When the session's last answer ended; 0 while it works or before its first message.
export function finishedAt(claudeDir, pid) {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(claudeDir, 'sessions', `${pid}.json`), 'utf8'));
    return s.status === 'idle' && s.promptedAt ? Number(s.statusUpdatedAt) || 0 : 0;
  } catch {
    return 0;
  }
}

export function deriveState(agent, hasPending) {
  const a = agent || {};
  if (hasPending || a.status === 'waiting' || a.state === 'blocked') return 'needs_you';
  if (a.status === 'busy') return 'working';
  if (a.state === 'failed' || a.state === 'stopped' || a.state === 'done') return a.state;
  if (a.state === 'working') return 'working';
  return a.pid ? 'idle' : 'done';
}

// Usage only rises inside a window, so: latest reset time first, then the highest percentage in it.
// Idle sessions keep re-saving old values; this ignores them.
export function selectLimits(statuses, now) {
  let asOf = null;
  const pick = (name) => {
    let best = null;
    let seen = null;
    for (const s of statuses) {
      const w = s && s.rate_limits && s.rate_limits[name];
      if (!w || !Number.isFinite(w.used_percentage) || !Number.isFinite(w.resets_at)) continue;
      if (w.resets_at * 1000 <= now) continue;
      if (!best || w.resets_at > best.resetsAt || (w.resets_at === best.resetsAt && w.used_percentage > best.pct)) {
        best = { pct: w.used_percentage, resetsAt: w.resets_at };
        seen = s.savedAt;
      } else if (w.resets_at === best.resetsAt && w.used_percentage === best.pct) {
        seen = Math.max(seen, s.savedAt);
      }
    }
    if (seen && (!asOf || seen > asOf)) asOf = seen;
    return best;
  };
  return { fiveHour: pick('five_hour'), sevenDay: pick('seven_day'), asOf };
}

const STALE_MS = 30 * 24 * 60 * 60 * 1000; // well past the 7-day limit window

// Removes old status files and leftover .tmp files, except those of the session ids in `keep`.
export function pruneStatuses(home, keep, now = Date.now()) {
  const dir = path.join(home, 'status');
  let names;
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const name of names) {
    if (!/\.(json|tmp)$/.test(name) || keep.includes(name.split('.')[0])) continue;
    const file = path.join(dir, name);
    try {
      if (now - fs.lstatSync(file).mtimeMs > STALE_MS) fs.unlinkSync(file);
    } catch { /* gone already, or not a file */ }
  }
}

export function readStatuses(home) {
  const dir = path.join(home, 'status');
  const out = new Map();
  let names;
  try { names = fs.readdirSync(dir); } catch { return out; }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    try {
      out.set(name.slice(0, -5), JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')));
    } catch { /* half-written or foreign file */ }
  }
  return out;
}
