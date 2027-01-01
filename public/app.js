/* Chrome 56: no modules, ?., ??, object spread, optional catch binding, padStart or AbortController.
   All session data goes in through textContent, never as HTML. */
'use strict';

const view = document.getElementById('view');
const POLL_MS = 2000;
const GUARD_MS = 600;
const WHO = { you: 'your prompt', claude: 'answer', thinking: 'thinking' };
const STATE_WORD = { needs_you: 'needs you', working: 'working', finished: 'finished', idle: 'idle', done: 'done', failed: 'failed', stopped: 'stopped' };
const STATE_ORDER = ['needs_you', 'finished', 'working', 'idle', 'failed', 'done', 'stopped'];
// Characters that are invisible or reorder text would let a command read differently from what runs.
const UNSAFE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g;

let deck = null;
let detail = null; // { key, session, feed }
let offset = 0; // server clock minus phone clock
let seenAt = 0;
let screen = null; // the current view: { key, update() }
let timer = null;
let polling = false;
let again = false;
let noticeTimer = null;
const cards = new Map(); // pending id -> card, kept so typed text survives polls and navigation
const answered = new Set();
const announced = new Set(); // pending ids already read out to a screen reader

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function add(parent) {
  for (let i = 1; i < arguments.length; i += 1) if (arguments[i]) parent.appendChild(arguments[i]);
  return parent;
}

function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

// Rebuild a node only when its data changed.
function changed(node, value) {
  const sig = JSON.stringify(value);
  if (node.sig === sig) return false;
  node.sig = sig;
  return true;
}

function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

function visibleText(value) {
  return String(value).replace(/\r\n/g, '\n').replace(UNSAFE, (c) => '\\u' + ('000' + c.charCodeAt(0).toString(16)).slice(-4));
}

const folder = (cwd) => String(cwd || '').split('/').filter(Boolean).pop() || '';
// Server time shown in the Mac's timezone: this old Chrome has outdated timezone rules.
const clockTime = (ms) => new Date(ms - deck.tz * 60000).toISOString().slice(11, 16);
const two = (n) => ('0' + n).slice(-2);

function countdown(resetsAt) {
  const s = Math.floor((resetsAt * 1000 - Date.now() - offset) / 1000);
  if (s <= 0) return 'resetting';
  if (s >= 86400) return 'resets in ' + Math.floor(s / 86400) + 'd ' + Math.floor(s % 86400 / 3600) + 'h';
  return 'resets in ' + Math.floor(s / 3600) + 'h ' + two(Math.floor(s % 3600 / 60)) + 'm ' + two(s % 60) + 's';
}

function notice(text) {
  const node = document.getElementById('notice');
  node.textContent = text;
  node.hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { node.hidden = true; }, 4000);
}

/* ---------- network ---------- */

function api(url, options) {
  // Chrome 56 sends no cookies unless credentials is set.
  const request = fetch(url, Object.assign({ credentials: 'same-origin', cache: 'no-store' }, options));
  // The Mac may take 90 s to write down speech, and over 20 s to type into Terminal.
  const wait = url.indexOf('/api/voice') === 0 ? 100000 : url === '/api/send' || url === '/api/control' ? 30000 : 8000;
  const slow = new Promise((resolve, reject) => setTimeout(() => reject(new Error('timeout')), wait));
  return Promise.race([request, slow]);
}

async function getJson(url) {
  const res = await api(url);
  if (!res.ok) {
    const error = new Error('HTTP ' + res.status);
    error.status = res.status;
    throw error;
  }
  return res.json();
}

async function post(url, body) {
  const res = await api(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return res.json();
}

async function poll() {
  if (polling) {
    again = true;
    return;
  }
  clearTimeout(timer);
  if (document.visibilityState === 'hidden') return;
  polling = true;
  const link = document.getElementById('link');
  try {
    deck = await getJson('/api/deck');
    offset = deck.now - Date.now();
    seenAt = Date.now();
    const route = parseRoute();
    if (route.id) {
      const url = '/api/session/' + route.id + (route.agent ? '?agent=' + route.agent : '');
      try {
        detail = Object.assign({ key: route.key }, await getJson(url));
      } catch (e) {
        if (e.status !== 404) throw e;
        detail = { key: route.key, missing: true };
      }
    }
    link.hidden = true;
    view.classList.remove('lost');
    dropAnswered();
    render();
  } catch (e) {
    if (e.status === 401 || e.status === 403) {
      deck = null;
      seenAt = 0; // no data left on screen to give a time for
      screen = null;
      document.body.classList.remove('asking');
      link.hidden = true;
      clear(view);
      add(view, el('p', 'empty', 'Not paired. On the Mac, run: node deck.mjs open'));
    } else {
      link.textContent = seenAt ? 'Link lost. Showing data from ' + clockTime(seenAt + offset) : 'Link lost. Is the server running on the Mac?';
      link.hidden = false;
      view.classList.add('lost');
    }
  }
  polling = false;
  timer = setTimeout(poll, again ? 0 : POLL_MS);
  again = false;
}

// A card whose pending item is gone was answered somewhere else.
function dropAnswered() {
  const live = new Set(deck.pending.map((p) => p.id));
  cards.forEach((card, id) => {
    if (live.has(id)) return;
    if (document.body.contains(card.node)) notice('Answered or cancelled on the Mac.');
    cards.delete(id);
  });
}

const openPending = () => deck.pending.filter((p) => !answered.has(p.id)).sort((a, b) => a.createdAt - b.createdAt);

/* ---------- routing ---------- */

function parseRoute() {
  const m = /^#\/s\/([A-Za-z0-9_-]{1,80})(?:\/a\/([A-Za-z0-9_-]{1,80})|\/(skills|close|options))?$/.exec(location.hash);
  if (m) return { id: m[1], agent: m[2] || null, page: m[3] || 'session', key: m[1] + '/' + (m[3] || m[2] || '') };
  const page = { '#/new': 'new', '#/graph': 'graph' }[location.hash] || 'deck';
  return { id: null, agent: null, page, key: page };
}

// A new card shows up without taking focus, so a screen reader has to be told about it.
function announce() {
  const fresh = openPending().filter((p) => !announced.has(p.id));
  if (!fresh.length) return;
  const said = fresh.map((p) => {
    announced.add(p.id);
    const session = deck.sessions.find((s) => s.id === p.sessionId);
    return visibleText(heading(p) + ', in ' + (folder(session && session.cwd) || 'an unknown folder'));
  });
  // Written even when the words match the last ones: it is a different request.
  document.getElementById('say').textContent = said.join('. ');
}

function render() {
  if (!deck) return;
  announce();
  const need = deck.sessions.filter((s) => s.state === 'needs_you').length;
  const needNode = document.getElementById('need');
  setText(needNode, need + ' need you');
  needNode.className = need ? 'hot' : '';
  setText(document.getElementById('busy'), deck.sessions.filter((s) => s.state === 'working').length + ' working');
  const route = parseRoute();
  if (!screen || screen.key !== route.key) {
    document.body.classList.remove('asking');
    if (screen && screen.leave) screen.leave();
    clear(view);
    view.classList.remove('typing');
    screen = SCREENS[route.page](route);
    screen.key = route.key;
  }
  screen.update();
}

/* ---------- deck ---------- */

function gauge(name) {
  const node = el('div', 'gauge');
  const num = el('div', 'gauge-num');
  const reset = el('div', 'gauge-reset');
  const segs = el('div', 'segs');
  for (let i = 0; i < 25; i += 1) add(segs, el('i'));
  const head = add(el('div', 'gauge-head'), num, add(el('div', 'grow'), el('div', 'gauge-name', name), reset));
  add(node, head, segs);
  // A screen reader gets the group's label in place of the loose pieces inside it.
  node.setAttribute('role', 'group');
  head.setAttribute('aria-hidden', 'true');
  segs.setAttribute('aria-hidden', 'true');
  let limit = null;
  return {
    node,
    tick() {
      const left = limit ? countdown(limit.resetsAt) : 'no data';
      setText(reset, left);
      // No seconds, so the label does not change every second.
      const label = [name, limit ? Math.round(limit.pct) + '%' : '', left.replace(/ \d\ds$/, '')].filter(Boolean).join(', ');
      if (changed(node, label)) node.setAttribute('aria-label', label);
    },
    set(value) {
      limit = value;
      const pct = value ? Math.round(value.pct) : 0;
      setText(num, value ? pct + '%' : '--%');
      node.className = 'gauge' + (!value ? ' none' : pct >= 90 ? ' full' : '');
      const lit = Math.min(25, Math.ceil(pct / 4));
      for (let i = 0; i < 25; i += 1) segs.childNodes[i].className = i < lit ? 'on' : '';
      this.tick();
    },
  };
}

function drawTrace(canvas, counts) {
  const ratio = window.devicePixelRatio || 1;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (!w || !h) return;
  canvas.width = w * ratio;
  canvas.height = h * ratio;
  const g = canvas.getContext('2d');
  g.scale(ratio, ratio);
  g.strokeStyle = '#132821';
  g.lineWidth = 1;
  g.beginPath();
  for (let i = 1; i < 6; i += 1) { g.moveTo(Math.round(w * i / 6) + 0.5, 0); g.lineTo(Math.round(w * i / 6) + 0.5, h); }
  g.moveTo(0, Math.round(h / 2) + 0.5);
  g.lineTo(w, Math.round(h / 2) + 0.5);
  g.stroke();
  const top = Math.max(4, Math.max.apply(null, counts));
  g.strokeStyle = '#93ecc9';
  g.shadowColor = '#93ecc9';
  g.shadowBlur = 6;
  g.lineWidth = 1.5;
  g.lineJoin = 'round';
  g.beginPath();
  counts.forEach((count, i) => {
    const x = i * w / (counts.length - 1);
    const y = h - 5 - Math.sqrt(count / top) * (h - 10);
    if (i) g.lineTo(x, y); else g.moveTo(x, y);
  });
  g.stroke();
}

function fillRow(row, s) {
  row.className = 'row ' + s.state;
  clear(row);
  const running = s.subagents.filter((a) => a.running).length;
  const meta = add(el('div', 'meta'), s.model ? el('span', 'model', s.model) : null);
  if (s.contextPct !== null) {
    const mini = el('span', 'mini');
    for (let i = 0; i < 10; i += 1) add(mini, el('i', i < Math.round(s.contextPct / 10) ? 'on' : ''));
    add(meta, el('span', '', 'context'), mini, el('span', '', Math.round(s.contextPct) + '%'));
  }
  if (running) add(meta, el('span', 'agents', running + (running === 1 ? ' agent' : ' agents')));
  const doing = s.state === 'needs_you' && s.waitingFor && !s.doing ? s.waitingFor : s.doing;
  add(row,
    add(el('div', 'line'), el('span', 'grow name', s.name), el('span', 'state', STATE_WORD[s.state])),
    add(el('div', 'doing grow'), el('b', '', folder(s.cwd)), document.createTextNode(doing)),
    meta.firstChild ? meta : null);
}

function link(href, text) {
  const a = el('a', 'btn', text);
  a.href = href;
  return a;
}

function deckScreen() {
  const root = el('div', 'deck');
  const meters = el('section', 'meters');
  const five = gauge('5-hour limit');
  const week = gauge('weekly limit');
  const asof = el('p', 'asof');
  const canvas = el('canvas');
  canvas.setAttribute('role', 'img');
  const peak = el('span');
  add(meters, five.node, week.node, asof,
    add(el('div', 'scope'), canvas, el('div', 'sweep')),
    add(el('div', 'scope-cap'), el('span', '', '60 min ago'), peak, el('span', '', 'now')),
    add(el('div', 'tools'), link('#/new', 'New session'), link('#/graph', 'Agent graph')));
  const list = el('section', 'rows');
  const empty = el('p', 'empty', 'No Claude sessions. Start one on the Mac and it shows up here.');
  const broken = el('p', 'warn');
  add(root, meters, list);
  add(view, root);
  const rows = new Map();
  let counts = [];
  return {
    tick() { five.tick(); week.tick(); },
    redraw() { drawTrace(canvas, counts); },
    update() {
      const limits = deck.limits;
      five.set(limits.fiveHour);
      week.set(limits.sevenDay);
      const stale = limits.asOf && deck.now - limits.asOf > 10 * 60000;
      setText(asof, limits.asOf
        ? 'limits as of ' + clockTime(limits.asOf) + (stale ? ', stale until Claude replies again' : '')
        : 'No limit data yet. It arrives with the next reply in a terminal session.');
      const total = new Array(60).fill(0);
      deck.sessions.forEach((s) => s.activity.forEach((n, i) => { total[i] += n; }));
      if (changed(canvas, total)) {
        counts = total;
        drawTrace(canvas, counts);
        const max = Math.max.apply(null, total);
        setText(peak, max ? 'activity, peak ' + max + '/min' : 'no activity');
        canvas.setAttribute('aria-label', peak.textContent);
      }
      const sorted = deck.sessions.slice().sort((a, b) =>
        STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state) || (b.startedAt || 0) - (a.startedAt || 0));
      const live = new Set(sorted.map((s) => s.id));
      rows.forEach((row, id) => {
        if (live.has(id)) return;
        list.removeChild(row);
        rows.delete(id);
      });
      // Above the rows, so a long list cannot push it out of sight.
      if (deck.listFailed) {
        setText(broken, 'Cannot list Claude sessions on the Mac. See ~/.mac-deck/server.log.' + (sorted.length ? ' This list may be out of date.' : ''));
        if (!broken.parentNode) list.insertBefore(broken, list.firstChild);
      } else if (broken.parentNode) list.removeChild(broken);
      const top = deck.listFailed ? 1 : 0;
      sorted.forEach((s, i) => {
        let row = rows.get(s.id);
        if (!row) {
          row = el('a');
          row.href = '#/s/' + s.id;
          rows.set(s.id, row);
        }
        if (changed(row, [s.state, s.name, s.cwd, s.model, s.doing, s.waitingFor, s.contextPct, s.subagents.filter((a) => a.running).length])) fillRow(row, s);
        if (list.childNodes[top + i] !== row) list.insertBefore(row, list.childNodes[top + i] || null);
      });
      if (sorted.length || deck.listFailed) { if (empty.parentNode) list.removeChild(empty); } else add(list, empty);
    },
  };
}

/* ---------- session ---------- */

function sessionScreen(route) {
  const head = el('header', 'sess-head');
  const back = el('button', 'back', '< back');
  back.onclick = () => {
    location.hash = route.agent ? '#/s/' + route.id : '#/';
  };
  const title = el('h2', 'grow');
  const sub = el('p', 'grow');
  const state = el('span', 'state');
  const close = route.agent ? null : link('#/s/' + route.id + '/close', 'X');
  if (close) {
    close.className = 'close';
    close.setAttribute('aria-label', 'Close this session');
  }
  add(head, back, add(el('div', 'title'), title, sub), state, close);
  const pin = el('section', 'pin');
  const subs = el('div', 'subs');
  const feed = el('div', 'feed');
  const body = add(el('div', 'sess-body'), pin, add(el('div', 'stream'), subs, feed));
  const mic = route.agent ? null : micBar(route.id);
  add(view, head, body, mic && mic.node);
  const items = new Map();
  let showEnded = false;
  let atEnd = true;
  feed.onscroll = () => { atEnd = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 24; };

  function drawSubs(session) {
    if (!changed(subs, [session.subagents, showEnded])) return;
    clear(subs);
    const ended = session.subagents.filter((a) => !a.running);
    session.subagents.filter((a) => a.running || showEnded).forEach((a) => {
      const link = el('a', 'sub' + (a.running ? '' : ' ended'));
      link.href = '#/s/' + route.id + '/a/' + a.id;
      add(link, add(el('div', 'grow'), el('div', 'grow', a.description || a.type), el('small', '', [a.type, a.model].filter(Boolean).join(', '))),
        el('span', 'state' + (a.running ? ' working' : ''), a.running ? 'running' : 'ended'));
      add(subs, link);
    });
    if (ended.length) {
      const toggle = el('button', 'sub ended', (showEnded ? 'hide ' : 'show ') + ended.length + ' ended ' + (ended.length === 1 ? 'agent' : 'agents'));
      toggle.onclick = () => { showEnded = !showEnded; drawSubs(session); };
      add(subs, toggle);
    }
  }

  function drawFeed(list, stick) {
    const live = new Set(list.map((i) => i.key));
    let removed = 0;
    if (!items.size) clear(feed);
    items.forEach((node, key) => {
      if (live.has(key)) return;
      removed += node.offsetHeight;
      feed.removeChild(node);
      items.delete(key);
    });
    list.forEach((i) => {
      if (items.has(i.key)) return;
      const node = el('div', 'item ' + i.who);
      if (WHO[i.who]) add(node, el('span', 'who', i.who === 'you' && route.agent ? 'task' : WHO[i.who]));
      add(node, el('pre', '', visibleText(i.text)));
      items.set(i.key, node);
      add(feed, node);
    });
    if (!items.size && !feed.firstChild) add(feed, el('p', 'empty', 'Nothing in the transcript yet.'));
    if (stick) feed.scrollTop = feed.scrollHeight;
    else feed.scrollTop -= removed;
  }

  return {
    leave() { if (mic) mic.release(); },
    // The keyboard opened or closed: keep the newest message in sight.
    redraw() { if (atEnd) feed.scrollTop = feed.scrollHeight; },
    update() {
      if (!detail || detail.key !== route.key) return;
      if (detail.missing) {
        head.className = 'sess-head';
        setText(title, 'Session closed');
        setText(sub, 'It is no longer in Claude\u2019s list.');
        setText(state, '');
        if (mic) mic.node.hidden = true;
        if (close) close.hidden = true;
        clear(pin);
        return;
      }
      const s = detail.session;
      const agent = route.agent && s.subagents.find((a) => a.id === route.agent);
      head.className = 'sess-head ' + s.state;
      setText(title, agent ? agent.description || agent.type : s.name);
      setText(sub, agent ? [agent.model, 'agent of ' + s.name].filter(Boolean).join(', ') : [folder(s.cwd), s.model].filter(Boolean).join(', ') + (s.contextPct === null ? '' : ', context ' + Math.round(s.contextPct) + '%'));
      setText(state, agent ? (agent.running ? 'running' : 'ended') : STATE_WORD[s.state]);
      if (close) close.hidden = !s.open;
      const stick = !items.size || atEnd;
      drawPin(pin, s);
      if (mic) {
        mic.node.hidden = s.kind !== 'interactive' || s.state === 'needs_you';
        if (mic.node.hidden) mic.release();
        mic.model(s.model);
      }
      if (!route.agent) drawSubs(s);
      drawFeed(detail.feed, stick);
    },
  };
}

/* ---------- dictation ---------- */

const MAX_TALK_MS = 120000;
// Kept by session id: a mic bar is rebuilt on every visit, while its work may still be running.
const drafts = new Map(); // session id -> text not sent yet
const working = new Map(); // session id -> 'writing' or 'sending'
const bars = new Map(); // session id -> draw() of its newest mic bar

// Each output sample is the average of the input samples in its window.
function to16k(samples, rate) {
  const out = new Float32Array(Math.floor(samples.length * 16000 / rate));
  for (let i = 0; i < out.length; i += 1) {
    const from = Math.floor(i * rate / 16000);
    const to = Math.floor((i + 1) * rate / 16000);
    let sum = 0;
    for (let j = from; j < to; j += 1) sum += samples[j];
    out[i] = sum / (to - from);
  }
  return out;
}

function wavFile(chunks, rate) {
  let samples = new Float32Array(chunks.reduce((n, c) => n + c.length, 0));
  chunks.reduce((at, c) => { samples.set(c, at); return at + c.length; }, 0);
  // A phone that ignores the 16 kHz request would pass the server's size limit in about a minute.
  if (rate > 16000) {
    samples = to16k(samples, rate);
    rate = 16000;
  }
  const length = samples.length;
  const wav = new DataView(new ArrayBuffer(44 + length * 2));
  const word = (at, text) => { for (let i = 0; i < 4; i += 1) wav.setUint8(at + i, text.charCodeAt(i)); };
  word(0, 'RIFF'); wav.setUint32(4, 36 + length * 2, true); word(8, 'WAVE');
  word(12, 'fmt '); wav.setUint32(16, 16, true); wav.setUint16(20, 1, true); wav.setUint16(22, 1, true);
  wav.setUint32(24, rate, true); wav.setUint32(28, rate * 2, true); wav.setUint16(32, 2, true); wav.setUint16(34, 16, true);
  word(36, 'data'); wav.setUint32(40, length * 2, true);
  let at = 44;
  samples.forEach((v) => { wav.setInt16(at, Math.max(-1, Math.min(1, v)) * 32767, true); at += 2; });
  return wav.buffer;
}

// Resolves to a function that stops the phone's mic and returns the recording.
async function record() {
  // This phone's own sound processing garbles speech so much that the words come out wrong.
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
  const ctx = new AudioContext({ sampleRate: 16000 });
  const chunks = [];
  const tap = ctx.createScriptProcessor(4096, 1, 1);
  tap.onaudioprocess = (e) => chunks.push(new Float32Array(e.inputBuffer.getChannelData(0)));
  ctx.createMediaStreamSource(stream).connect(tap);
  tap.connect(ctx.destination);
  ctx.resume();
  return () => {
    stream.getTracks().forEach((t) => t.stop());
    tap.onaudioprocess = null;
    ctx.close();
    return wavFile(chunks, ctx.sampleRate);
  };
}

// Type a reply, or hold to talk and release to get the text. A separate button sends it.
function micBar(sessionId) {
  const node = el('div', 'mic');
  const text = el('textarea');
  const lang = el('button', 'lang');
  const talk = el('button', 'talk', 'Hold to talk');
  const send = el('button', 'send', 'Send');
  const skills = link('#/s/' + sessionId + '/skills', '/');
  skills.setAttribute('aria-label', 'Use a skill');
  const options = link('#/s/' + sessionId + '/options', 'Mode');
  options.classList.add('options');
  options.setAttribute('aria-label', 'Model, mode and clear');
  add(node, add(el('div', 'write'), text, options, skills), lang, talk, send);
  text.placeholder = 'Type a reply';
  text.setAttribute('aria-label', 'Reply to this session');
  let press = null; // the hold in progress

  function draw() {
    const value = drafts.get(sessionId) || '';
    const moved = text.value !== value;
    if (moved) text.value = value;
    text.rows = value ? 3 : 1;
    if (moved) text.scrollTop = text.scrollHeight;
    const busy = working.get(sessionId);
    send.disabled = Boolean(busy) || Boolean(press) || !value.trim();
    talk.disabled = Boolean(busy);
    if (!press) show(busy === 'writing' ? 'Writing...' : 'Hold to talk', busy === 'writing' ? 'wait' : '');
  }

  // This bar may be gone by the time slow work ends, so draw the one now on screen.
  const redraw = () => bars.get(sessionId)();

  function show(label, cls) {
    talk.textContent = label;
    talk.className = 'talk ' + (cls || '');
  }

  function drawLang() {
    lang.textContent = (localStorage.lang || 'en').toUpperCase();
    lang.setAttribute('aria-label', 'Spoken language: ' + (localStorage.lang === 'fr' ? 'French' : 'English'));
  }

  async function hold() {
    if (press || working.has(sessionId)) return;
    const mine = { stop: null, timer: null };
    press = mine;
    show('Wait...', 'wait');
    draw();
    try {
      const stop = await record();
      if (press !== mine) return stop(); // released before the mic was ready
      mine.stop = stop;
      mine.timer = setTimeout(release, MAX_TALK_MS);
      show('Listening', 'live');
    } catch (e) {
      if (press === mine) press = null;
      draw();
      notice(e.name === 'NotAllowedError' ? 'Allow the microphone for this page in Chrome.' : 'This phone\u2019s mic is not available.');
    }
  }

  async function release() {
    if (!press) return;
    const stop = press.stop;
    clearTimeout(press.timer);
    press = null;
    if (!stop) {
      draw();
      return;
    }
    working.set(sessionId, 'writing');
    draw();
    try {
      await new Promise((r) => setTimeout(r, 300)); // the last word is still on its way from the mic
      const wav = stop();
      const res = await api('/api/voice?lang=' + (localStorage.lang || 'en'), { method: 'POST', headers: { 'content-type': 'audio/wav' }, body: wav });
      const r = await res.json();
      if (r.text) drafts.set(sessionId, ((drafts.get(sessionId) || '').trim() + ' ' + r.text).trim());
      else notice(r.error || 'Nothing heard. Try again.');
    } catch (e) {
      notice('Could not reach the Mac. Say it again.');
    }
    working.delete(sessionId);
    redraw();
  }

  talk.addEventListener('touchstart', (e) => {
    e.preventDefault();
    hold();
  }, { passive: false });
  talk.addEventListener('touchend', release);
  talk.addEventListener('touchcancel', release);
  talk.addEventListener('contextmenu', (e) => e.preventDefault());
  text.oninput = () => {
    drafts.set(sessionId, text.value);
    draw();
  };
  text.onfocus = () => view.classList.add('typing');
  text.onblur = () => view.classList.remove('typing');
  lang.onclick = () => {
    localStorage.lang = localStorage.lang === 'fr' ? 'en' : 'fr';
    drawLang();
  };

  send.onclick = async () => {
    const sent = text.value;
    working.set(sessionId, 'sending');
    draw();
    try {
      const r = await post('/api/send', { sessionId, text: sent });
      const now = drafts.get(sessionId) || '';
      // Keep what was typed after it. A draft that no longer starts with the sent text stays whole.
      if (r.ok && now.indexOf(sent) === 0) drafts.set(sessionId, now.slice(sent.length).replace(/^\s+/, ''));
      notice(r.error || 'Sent to Claude.');
    } catch (e) {
      notice('No answer from the Mac. Check the session before sending again.');
    }
    working.delete(sessionId);
    redraw();
  };

  bars.set(sessionId, draw);
  drawLang();
  draw();
  // The button is named after the model in use.
  return {
    node,
    release,
    model(name) {
      const short = name.split(' ')[0];
      setText(options, short || 'Mode');
      options.setAttribute('aria-label', short ? short + ': model, mode and clear' : 'Model, mode and clear');
    }
  };
}

/* ---------- new, close, skills ---------- */

function page(title, backTo) {
  const back = el('button', 'back', '< back');
  back.onclick = () => { location.hash = backTo; };
  const body = el('div', 'page');
  add(view, add(el('header', 'sess-head'), back, add(el('div', 'title'), el('h2', 'grow', title))), body);
  return body;
}

function newScreen() {
  const body = page('New session', '#/');
  const list = add(el('div'), el('p', 'empty', 'Loading folders\u2026'));
  add(body, list);
  let id = null;
  let since = 0;

  async function start(cwd) {
    if (id || since) return;
    since = Date.now();
    clear(list);
    add(list, el('p', 'empty', 'Starting Claude in ' + folder(cwd) + '\u2026'));
    try {
      const r = await post('/api/new', { cwd });
      if (!r.id) throw new Error(r.error);
      id = r.id;
      poll();
    } catch (e) {
      since = 0;
      notice('Could not start it. Check the Mac.');
      load();
    }
  }

  async function load() {
    try {
      const r = await getJson('/api/folders');
      clear(list);
      r.folders.forEach((cwd) => {
        const b = el('button', 'sub');
        add(b, add(el('div', 'grow'), el('div', 'grow', folder(cwd)), el('small', 'grow', visibleText(cwd))));
        b.onclick = () => start(cwd);
        add(list, b);
      });
      if (!r.folders.length) add(list, el('p', 'empty', 'No folders yet. Use Claude in a folder on the Mac once.'));
    } catch (e) {
      clear(list);
      add(list, el('p', 'empty', 'Could not load the folders. Go back and try again.'));
    }
  }
  load();

  return {
    update() {
      if (!id) return;
      if (deck.sessions.some((s) => s.id === id)) location.replace('#/s/' + id);
      else if (Date.now() - since > 20000) {
        id = null;
        clear(list);
        add(list, el('p', 'empty', 'Claude has not started yet. Look at the Mac\u2019s Terminal.'));
      }
    },
  };
}

function closeScreen(route) {
  const session = deck.sessions.find((s) => s.id === route.id);
  const body = page('Close session', '#/s/' + route.id);
  const busy = session && (session.state === 'working' || session.state === 'needs_you');
  const yes = el('button', 'act go', 'Close it');
  const no = el('button', 'act', 'Keep it');
  no.onclick = () => { location.hash = '#/s/' + route.id; };
  yes.onclick = async () => {
    yes.disabled = no.disabled = true;
    try {
      const r = await post('/api/close', { sessionId: route.id });
      notice(r.error || 'Session closed.');
      location.hash = '#/';
    } catch (e) {
      yes.disabled = no.disabled = false;
      notice('No answer from the Mac. Try again.');
    }
  };
  add(body, el('p', 'ask-close', 'Close \u201c' + (session ? visibleText(session.name) : 'this session') + '\u201d?'),
    busy ? el('p', 'warn', 'Claude is still working in it. Closing stops that work.') : null,
    el('p', 'fine', 'The conversation is kept. To reopen it on the Mac, run: claude --resume'),
    add(el('div', 'actions'), no, yes));
  return { update() {} };
}

// Picking a skill puts it in the reply box, so words can be added before sending.
function skillScreen(route) {
  const body = page('Use a skill', '#/s/' + route.id);
  const search = el('input', 'search');
  search.type = 'search';
  search.placeholder = 'Search skills';
  search.setAttribute('aria-label', 'Search skills');
  const list = add(el('div'), el('p', 'empty', 'Loading skills\u2026'));
  add(body, search, list);
  let all = null;

  function draw() {
    if (!all) return;
    const words = search.value.toLowerCase().split(/\s+/);
    const hits = all.filter((s) => words.every((w) => (s.name + ' ' + s.about).toLowerCase().indexOf(w) >= 0));
    clear(list);
    hits.forEach((s) => {
      const b = add(el('button', 'sub skill'), add(el('div', 'grow'), el('div', 'grow', '/' + visibleText(s.name)), el('small', '', visibleText(s.about))));
      b.onclick = () => {
        drafts.set(route.id, ('/' + s.name + ' ' + (drafts.get(route.id) || '').replace(/^\/\S+\s*/, '')));
        location.hash = '#/s/' + route.id;
      };
      add(list, b);
    });
    if (!hits.length) add(list, el('p', 'empty', all.length ? 'No skill matches.' : 'No skills known yet. Send this session a message first.'));
  }
  search.oninput = draw;
  getJson('/api/skills/' + route.id).then((r) => {
    all = r.skills;
    draw();
  }, () => {
    clear(list);
    add(list, el('p', 'empty', 'Could not load the skills. Go back and try again.'));
  });
  return { update() {} };
}

const MODELS = [['fable', 'Fable', 'For the toughest work'], ['opus', 'Opus', 'For complex and everyday work'],
  ['sonnet', 'Sonnet', 'Efficient for simpler tasks'], ['haiku', 'Haiku', 'Fastest, for quick answers']];
const MODES = [['manual', 'Manual', 'Asks before edits and commands'], ['accept edits', 'Accept edits', 'Edits files without asking'],
  ['plan', 'Plan', 'Makes a plan and changes nothing'], ['auto', 'Auto', 'Works alone and blocks risky actions']];

function optionScreen(route) {
  const body = page('Model, mode, clear', '#/s/' + route.id);
  let busy = false;
  let mode = null;

  async function change(action, value) {
    busy = true;
    draw();
    try {
      return await post('/api/control', { sessionId: route.id, action, value });
    } catch (e) {
      return { error: 'No answer from the Mac. Check the session there.' };
    } finally {
      busy = false;
      draw();
    }
  }

  function choices(list, pick) {
    const box = el('div');
    const buttons = list.map((x) => {
      const now = el('span', 'state');
      const b = add(el('button', 'sub pick'), add(el('div', 'grow'), el('div', 'grow', x[1]), el('small', '', x[2])), now);
      b.onclick = () => pick(x[0], x[1]);
      add(box, b);
      return { b, now, x };
    });
    return { box, draw(current) {
      buttons.forEach((c) => {
        const on = c.x[0] === current;
        c.b.disabled = busy;
        c.b.setAttribute('aria-pressed', String(on));
        setText(c.now, on ? 'now' : '');
      });
    } };
  }

  const models = choices(MODELS, async (value, label) => {
    const r = await change('model', value);
    notice(r.error || 'Switched to ' + label + '.');
    poll();
  });
  const modes = choices(MODES, async (value, label) => {
    const r = await change('mode', value);
    if (r.mode) mode = r.mode;
    notice(r.error || (r.mode === value ? label + ' mode is on.' : 'Claude stayed in ' + r.mode + ' mode.'));
    draw();
  });
  const wipe = el('button', 'act', 'Clear chat');
  const keep = el('button', 'act', 'Keep it');
  keep.hidden = true;
  keep.onclick = () => { keep.hidden = true; setText(wipe, 'Clear chat'); wipe.className = 'act'; };
  wipe.onclick = async () => {
    if (keep.hidden) {
      keep.hidden = false;
      setText(wipe, 'Yes, clear it');
      wipe.className = 'act go';
      return;
    }
    const r = await change('clear');
    notice(r.error || 'Chat cleared.');
    if (r.id) location.replace('#/s/' + r.id);
    else keep.onclick();
  };

  function draw() {
    const s = deck.sessions.find((x) => x.id === route.id);
    models.draw(s && s.model.split(' ')[0].toLowerCase());
    modes.draw(mode);
    wipe.disabled = keep.disabled = busy;
  }

  add(body, el('h3', 'part', 'Model'), models.box,
    el('p', 'fine', 'Also becomes the default for new sessions. Mid-chat, Claude re-reads the whole chat, which uses more of your limit.'),
    el('h3', 'part', 'Mode'), modes.box,
    el('h3', 'part', 'Clear'), el('p', 'fine', 'Starts an empty chat in the same window. The old one is kept: claude --resume'),
    add(el('div', 'actions'), keep, wipe));
  change('mode', '').then((r) => {
    if (r.mode) mode = r.mode;
    else notice(r.error);
    draw();
  });
  return { update: draw };
}

/* ---------- agent graph ---------- */

function graphScreen() {
  const body = page('Agent graph', '#/');
  const box = el('div', 'graph');
  add(body, box);
  const svg = (tag) => document.createElementNS('http://www.w3.org/2000/svg', tag);
  let nodes = [];

  function node(parent, cls, href, name, state, doing, model) {
    const a = el(href ? 'a' : 'div', 'node ' + cls);
    if (href) a.href = href;
    add(a, add(el('div', 'line'), el('span', 'grow name', name), el('span', 'state', state)), doing ? add(el('p', 'doing'), model ? el('b', '', model) : null, document.createTextNode(doing)) : null);
    add(box, a);
    const n = { a, parent, live: / (working|needs_you)/.test(' ' + cls) };
    nodes.push(n);
    return n;
  }

  // One line per node: down its parent's trunk, then across. Lines to busy agents move.
  function wires() {
    const old = box.querySelector('svg');
    if (old) box.removeChild(old);
    const root = svg('svg');
    root.setAttribute('width', box.clientWidth);
    root.setAttribute('height', box.scrollHeight);
    root.setAttribute('aria-hidden', 'true');
    nodes.slice().sort((a, b) => a.live - b.live).forEach((n) => {
      if (!n.parent) return;
      const from = n.parent.a;
      const x = from.offsetLeft + 13;
      const y = n.a.offsetTop + 18;
      const path = svg('path');
      path.setAttribute('d', 'M' + x + ' ' + (from.offsetTop + from.offsetHeight) + 'V' + (y - 10) + 'Q' + x + ' ' + y + ' ' + (x + 10) + ' ' + y + 'H' + n.a.offsetLeft);
      path.setAttribute('class', 'wire' + (n.a.classList.contains('needs_you') ? ' ask' : n.live ? ' live' : ''));
      root.appendChild(path);
    });
    box.insertBefore(root, box.firstChild);
  }

  return {
    redraw: wires,
    update() {
      const sessions = deck.sessions.filter((s) => s.open)
        .sort((a, b) => STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state) || (b.startedAt || 0) - (a.startedAt || 0));
      const shown = sessions.map((s) => ({ s: [s.id, s.name, s.state, s.cwd, s.doing || s.waitingFor, s.model], agents: s.subagents.filter((a) => a.running) }));
      if (!changed(box, shown)) return;
      clear(box);
      nodes = [];
      const count = shown.reduce((n, x) => n + x.agents.length, 0);
      const mac = node(null, 'mac', null, 'this mac', sessions.length + (sessions.length === 1 ? ' session, ' : ' sessions, ') + count + (count === 1 ? ' agent' : ' agents'));
      sessions.forEach((s, i) => {
        const parent = node(mac, 'session ' + s.state, '#/s/' + s.id, s.name, STATE_WORD[s.state], folder(s.cwd) + ': ' + (shown[i].s[4] || 'nothing yet'), s.model);
        shown[i].agents.forEach((a) => node(parent, 'agent working', '#/s/' + s.id + '/a/' + a.id, a.description || a.type, a.type.split(':').pop(), a.doing || 'starting', a.model));
      });
      if (!sessions.length) add(box, el('p', 'empty', 'No open sessions.'));
      wires();
    },
  };
}

const SCREENS = { deck: deckScreen, session: sessionScreen, new: newScreen, close: closeScreen, skills: skillScreen, options: optionScreen, graph: graphScreen };

/* ---------- pending ---------- */

function drawPin(pin, session) {
  const waiting = openPending().filter((p) => p.sessionId === session.id);
  document.body.classList.toggle('asking', waiting.length > 0);
  if (!waiting.length) {
    const elsewhere = session.state === 'needs_you' && !deck.pending.some((p) => p.sessionId === session.id);
    if (!changed(pin, elsewhere ? ['mac', session.waitingFor] : null)) return;
    clear(pin);
    if (elsewhere) {
      const note = el('div', 'elsewhere', 'Answer this one on the Mac');
      if (session.waitingFor) add(note, el('small', '', 'waiting for ' + session.waitingFor));
      add(pin, note);
    }
    return;
  }
  const item = waiting[0];
  let card = cards.get(item.id);
  if (!card) {
    card = buildCard(item, session);
    cards.set(item.id, card);
  }
  setText(card.more, waiting.length > 1 ? (waiting.length - 1) + ' more waiting after this one' : '');
  pin.sig = undefined;
  if (pin.firstChild !== card.node) {
    clear(pin);
    add(pin, card.node);
    arm(card);
  }
  card.hint();
}

// Ignore taps just after a card appears, so a shifting screen cannot approve anything by accident.
function arm(card) {
  card.born = Date.now();
  card.node.classList.add('arming');
  setTimeout(() => card.node.classList.remove('arming'), GUARD_MS);
}

const tooSoon = (card) => Date.now() - card.born < GUARD_MS;

const LABELS = { old_string: 'old text', new_string: 'new text', file_path: 'file', plan: 'plan' };
const FIRST = ['plan', 'command', 'file_path', 'notebook_path', 'old_string', 'new_string', 'content'];

// Every key of the input, in full. Nothing is hidden or shortened on an approval screen.
function fields(parent, input) {
  const rank = (k) => (FIRST.indexOf(k) + 1) || FIRST.length + 1;
  Object.keys(input).sort((a, b) => rank(a) - rank(b)).forEach((key) => {
    const value = input[key];
    const box = el('div', 'field' + (key === 'old_string' ? ' old' : key === 'new_string' ? ' new' : ''));
    add(box, el('div', 'label', LABELS[key] || visibleText(key)));
    if (Array.isArray(value) && value.length && value.every((v) => v && typeof v === 'object' && !Array.isArray(v))) {
      value.forEach((v) => {
        const nested = el('div', 'nested');
        fields(nested, v);
        add(box, nested);
      });
    } else {
      add(box, el('pre', '', visibleText(typeof value === 'string' ? value : JSON.stringify(value, null, 2))));
    }
    add(parent, box);
  });
}

function questionForm(card, body, questions, onChange) {
  const picks = [];
  questions.forEach((q) => {
    const selected = new Set();
    const box = el('div', 'q');
    add(box, el('div', 'label', (q.header || 'question') + (q.multiSelect ? ' (pick any)' : '')), el('p', 'ask', visibleText(q.question)));
    const other = el('textarea');
    other.rows = 2;
    other.placeholder = q.multiSelect ? 'Add your own answer' : 'Or type your own answer';
    other.setAttribute('aria-label', 'Your own answer to: ' + q.question);
    const buttons = (q.options || []).map((option) => {
      const b = el('button', 'opt', visibleText(option.label));
      if (option.description) add(b, el('small', '', visibleText(option.description)));
      if (option.preview) add(b, el('pre', '', visibleText(option.preview)));
      b.onclick = () => {
        if (tooSoon(card)) return;
        if (!q.multiSelect) selected.clear();
        if (selected.has(option.label) && q.multiSelect) selected.delete(option.label);
        else selected.add(option.label);
        sync();
      };
      add(box, b);
      return { b, label: option.label };
    });
    function sync() {
      buttons.forEach((x) => x.b.setAttribute('aria-pressed', String(selected.has(x.label))));
      other.classList.toggle('on', Boolean(other.value.trim()) && (q.multiSelect || !selected.size));
      onChange();
    }
    other.oninput = () => {
      if (!q.multiSelect) selected.clear();
      sync();
    };
    buttons.forEach((x) => x.b.setAttribute('aria-pressed', 'false'));
    add(box, other);
    add(body, box);
    picks.push({
      question: q.question,
      value() {
        const typed = other.value.trim();
        if (!q.multiSelect) return selected.size ? Array.from(selected)[0] : typed;
        return Array.from(selected).concat(typed || []).join(', ');
      },
    });
  });
  return picks;
}

const heading = (item) => ({ question: 'Claude is asking', plan: 'Plan ready for review', permission: 'Allow ' + item.tool + '?' })[item.kind];

function buildCard(item, session) {
  const card = { born: 0, node: el('article', 'card'), more: el('p') };
  // A subagent or a worktree can run in another folder than the session's.
  const agent = item.agentId && (session.subagents || []).find((a) => a.id === item.agentId);
  const asker = agent ? 'asked by agent: ' + (agent.description || agent.type) : 'asked by an agent';
  const head = add(el('div', 'card-head'), el('h3', '', visibleText(heading(item))),
    el('p', '', visibleText('in ' + (item.cwd || session.cwd || 'an unknown folder'))),
    item.agentId && el('p', '', visibleText(asker)), card.more);
  const body = el('div', 'card-body');
  const hint = el('div', 'hint', 'more below, scroll to read it all');
  const actions = el('div', 'actions');
  add(card.node, head, body, add(el('div', 'card-foot'), hint, actions));

  card.hint = () => hint.classList.toggle('show', body.scrollHeight - body.scrollTop - body.clientHeight > 4);
  body.onscroll = card.hint;

  let busy = false;
  let ready = () => true;
  const buttons = [];
  const refresh = () => buttons.forEach((b) => { b.disabled = busy || (b.classList.contains('go') && !ready()); });

  function button(label, cls, done, answer) {
    const b = el('button', 'act ' + cls, label);
    b.onclick = async () => {
      if (tooSoon(card) || busy) return;
      busy = true;
      refresh();
      try {
        const res = await api('/api/answer', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(Object.assign({ id: item.id }, answer())),
        });
        if (!res.ok && res.status !== 409) throw new Error('HTTP ' + res.status);
        answered.add(item.id);
        cards.delete(item.id);
        notice(res.ok ? done : 'Already answered on the Mac.');
        render();
        poll();
      } catch (e) {
        busy = false;
        refresh();
        notice('Not sent (' + e.message + '). Try again or answer on the Mac.');
      }
    };
    buttons.push(b);
    add(actions, b);
  }

  // An optional note that goes with a refusal. Approving never sends it.
  function reasonField() {
    const label = 'Tell Claude what to do instead';
    const field = el('textarea');
    field.rows = 2;
    field.maxLength = 2000; // the server cuts longer text
    field.setAttribute('aria-label', label);
    add(body, add(el('div', 'q'), el('div', 'label', label), field));
    return () => field.value.trim();
  }

  if (item.kind === 'question' && Array.isArray(item.input.questions)) {
    let picks = [];
    ready = () => picks.length > 0 && picks.every((p) => p.value());
    picks = questionForm(card, body, item.input.questions, refresh);
    button('Don\u2019t answer', '', 'Told Claude you will not answer.', () => ({ behavior: 'deny', message: 'The user chose not to answer on the phone.' }));
    button('Send answer', 'go', 'Answer sent.', () => {
      const answers = {};
      picks.forEach((p) => { answers[p.question] = p.value(); });
      return { behavior: 'allow', answers };
    });
  } else if (item.kind === 'plan') {
    fields(body, item.input);
    const reason = reasonField();
    button('Keep planning', '', 'Told Claude to keep planning.', () => ({ behavior: 'deny', message: reason() || 'Keep planning.' }));
    button('Approve plan', 'go', 'Plan approved.', () => ({ behavior: 'allow' }));
  } else {
    fields(body, item.input);
    const reason = reasonField();
    // An empty message is left to the server, which then says it was denied from Mac Deck.
    button('Deny', '', 'Denied.', () => ({ behavior: 'deny', message: reason() || undefined }));
    button('Allow once', 'go', 'Allowed once.', () => ({ behavior: 'allow' }));
  }
  refresh();
  return card;
}

/* ---------- events ---------- */

document.getElementById('full').onclick = (e) => {
  e.currentTarget.blur();
  const root = document.documentElement;
  if (document.fullscreenElement || document.webkitFullscreenElement) (document.exitFullscreen || document.webkitExitFullscreen).call(document);
  else (root.requestFullscreen || root.webkitRequestFullscreen).call(root);
};

window.addEventListener('hashchange', () => {
  render();
  poll();
});
window.addEventListener('resize', () => {
  if (screen && screen.redraw) screen.redraw();
  cards.forEach((card) => { if (document.body.contains(card.node)) card.hint(); });
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    if (screen && screen.leave) screen.leave();
    return;
  }
  cards.forEach((card) => { if (document.body.contains(card.node)) arm(card); });
  poll();
});
setInterval(() => {
  if (document.visibilityState !== 'hidden' && screen && screen.tick) screen.tick();
}, 1000);
if (document.fonts) document.fonts.ready.then(() => { if (screen && screen.redraw) screen.redraw(); });
poll();
