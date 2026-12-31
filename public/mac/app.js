/* Mac Deck. Same old-browser rules as ../app.js. */
'use strict';

const view = document.getElementById('view');
const toast = document.getElementById('toast');
const sheet = document.getElementById('sheet');
let toastTimer = null;
let shown = ''; // the buttons on screen, to rebuild only when the list changes
let sound = null; // { draw(state) }
let sessions = null; // { link, badge }, the Sessions tile
let need = 0; // the number on its badge
let known = 0; // from the last good answer, so that a lost link does not vibrate again
let polling = false;
let pollTimer = null;
let down = false; // the last poll failed
let reading = false; // a GET of /api/mac is under way
let changes = 0; // goes up as a tap starts and ends: an answer asked for before is out of date
let lost = null; // the text of the error screen

// 24x24 line icons.
const ICONS = {
  snip: 'M4 8V6a2 2 0 0 1 2-2h2M16 4h2a2 2 0 0 1 2 2v2M20 16v2a2 2 0 0 1-2 2h-2M8 20H6a2 2 0 0 1-2-2v-2M12 8.5v7M8.5 12h7',
  copyarea: 'M4 8V6a2 2 0 0 1 2-2h2M12 4h2a2 2 0 0 1 2 2v1M4 12v2a2 2 0 0 0 2 2h1M12 10h7a1.5 1.5 0 0 1 1.5 1.5v7A1.5 1.5 0 0 1 19 20h-7a1.5 1.5 0 0 1-1.5-1.5v-7A1.5 1.5 0 0 1 12 10z',
  lock: 'M7 11h10a1.5 1.5 0 0 1 1.5 1.5v6A1.5 1.5 0 0 1 17 20H7a1.5 1.5 0 0 1-1.5-1.5v-6A1.5 1.5 0 0 1 7 11zM8 11V8a4 4 0 0 1 8 0v3',
  moon: 'M19.5 14.2A8 8 0 0 1 9.8 4.5a8 8 0 1 0 9.7 9.7z',
  windows: 'M4.5 5h6.5v6H4.5zM14 5h5.5v4H14zM14 12h5.5v7H14zM4.5 14H11v5H4.5z',
  search: 'M10.5 4.5a6 6 0 1 0 0 12 6 6 0 0 0 0-12zM15 15l5 5',
  copy: 'M9.5 8.5h8A1.5 1.5 0 0 1 19 10v8.5a1.5 1.5 0 0 1-1.5 1.5h-8A1.5 1.5 0 0 1 8 18.5V10a1.5 1.5 0 0 1 1.5-1.5zM5 15.5V6a2 2 0 0 1 2-2h8',
  paste: 'M9 5.5H7A1.5 1.5 0 0 0 5.5 7v11.5A1.5 1.5 0 0 0 7 20h10a1.5 1.5 0 0 0 1.5-1.5V7A1.5 1.5 0 0 0 17 5.5h-2M9.5 4h5v3.5h-5zM9 12h6M9 15.5h4',
  download: 'M12 4v10M8 10.5l4 4 4-4M5 16v2a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-2',
  folder: 'M4 7.5A1.5 1.5 0 0 1 5.5 6H10l2 2.5h6.5A1.5 1.5 0 0 1 20 10v7.5a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 17.5z',
  play: 'M8 5.5v13l11-6.5z',
  globe: 'M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16zM4 12h16M12 4c5 5 5 11 0 16M12 4c-5 5-5 11 0 16',
  code: 'M8.5 7.5L4 12l4.5 4.5M15.5 7.5L20 12l-4.5 4.5M13.5 5.5l-3 13',
  mic: 'M12 4a2.5 2.5 0 0 0-2.5 2.5v5a2.5 2.5 0 0 0 5 0v-5A2.5 2.5 0 0 0 12 4zM6.5 11.5a5.5 5.5 0 0 0 11 0M12 17v3M9 20h6',
  micoff: 'M12 4a2.5 2.5 0 0 0-2.5 2.5v5a2.5 2.5 0 0 0 5 0v-5A2.5 2.5 0 0 0 12 4zM6.5 11.5a5.5 5.5 0 0 0 11 0M12 17v3M9 20h6M5 4l14 16',
  quiet: 'M5 9.5v5h3l4.5 4v-13L8 9.5zM16 10a3 3 0 0 1 0 4',
  loud: 'M3.5 9.5v5h3l4.5 4v-13l-4.5 4zM14 10a3 3 0 0 1 0 4M16.5 7.5a6.5 6.5 0 0 1 0 9M19 5a10 10 0 0 1 0 14',
  mute: 'M5 9.5v5h3l4.5 4v-13L8 9.5zM16 10l4 4M20 10l-4 4',
  playpause: 'M4 6v12l8.5-6zM16 6.5v11M20 6.5v11',
  previous: 'M12 6v12l-8-6zM20 6v12l-8-6z',
  next: 'M4 6v12l8-6zM12 6v12l8-6z',
  shortcut: 'M12 4l8 4.5-8 4.5-8-4.5zM4 13l8 4.5 8-4.5',
  arrow: 'M9.5 6l6 6-6 6',
};
const SOLID = ['play', 'moon', 'playpause', 'previous', 'next'];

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

function icon(name) {
  const make = (tag) => document.createElementNS('http://www.w3.org/2000/svg', tag);
  const svg = make('svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  if (SOLID.indexOf(name) >= 0) svg.setAttribute('class', 'solid');
  const path = make('path');
  path.setAttribute('d', ICONS[name] || ICONS.shortcut);
  svg.appendChild(path);
  return svg;
}

function say(text) {
  toast.textContent = text;
  toast.className = 'on';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.className = ''; }, 1500 + text.length * 45);
}

async function api(body) {
  const options = { credentials: 'same-origin', cache: 'no-store' };
  if (body) Object.assign(options, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const slow = new Promise((resolve, reject) => setTimeout(() => reject(new Error('timeout')), 8000));
  const answer = fetch('/api/mac', options).then((res) => (res.status === 401 ? { error: 'Not paired. On the Mac, run: node deck.mjs open' } : res.json()));
  if (!body) {
    // No AbortController in Chrome 56: after the timeout the request is still under way.
    reading = true;
    const done = () => { reading = false; };
    answer.then(done, done);
  }
  return Promise.race([answer, slow]);
}

async function tap(id, value) {
  if (navigator.vibrate) navigator.vibrate(12);
  changes += 1;
  try {
    const r = await api({ id, value });
    if (r.error) say(r.error);
    else if (r.volume !== undefined && sound) sound.draw(r);
    return !r.error;
  } catch (e) {
    say('No answer from the Mac.');
    return false;
  } finally {
    changes += 1;
  }
}

// iOS action sheet: one action, one way out.
function ask(title, note, label, go) {
  const opener = document.activeElement;
  const close = () => {
    sheet.hidden = true;
    document.onkeydown = null;
    if (opener) opener.focus();
  };
  const head = el('h3', '', title);
  head.id = 'sheet-title';
  const yes = el('button', 'sheet-go', label);
  const no = el('button', 'sheet-no', 'Cancel');
  yes.onclick = () => { close(); go(); };
  no.onclick = close;
  sheet.textContent = '';
  sheet.onclick = (e) => { if (e.target === sheet) close(); };
  add(sheet, add(el('div', 'sheet-box'), add(el('div', 'sheet-top'), head, el('p', '', note), yes), no));
  sheet.hidden = false;
  no.focus();
  // No inert in Chrome 56: Tab is kept on the two buttons by hand.
  document.onkeydown = (e) => {
    if (e.key !== 'Escape' && e.key !== 'Tab') return;
    e.preventDefault();
    if (e.key === 'Escape') close();
    else (document.activeElement === no ? yes : no).focus();
  };
}

function press(node, b) {
  node.onclick = () => (b.ask ? ask(b.label + '?', b.ask, b.label, () => tap(b.id)) : tap(b.id));
  return node;
}

function soundCard() {
  const card = el('section', 'card sound');
  const range = el('input');
  range.type = 'range';
  range.min = 0;
  range.max = 100;
  range.setAttribute('aria-label', 'Volume');
  const step = (name, label, by) => {
    const b = add(el('button', 'plain'), icon(name));
    b.setAttribute('aria-label', label);
    b.onclick = () => set(Math.max(0, Math.min(100, Number(range.value) + by)));
    return b;
  };
  const round = (id, name, label) => {
    const b = add(el('button', 'round'), icon(name));
    b.setAttribute('aria-label', label);
    b.onclick = () => tap(id);
    return b;
  };
  const mute = round('mute', 'mute', 'Mute sound');
  const mic = round('mic', 'mic', 'Mute microphone');
  let dragging = false;
  let micOff = false; // the icon on the mic button
  const fill = () => { range.style.backgroundSize = range.value + '% 100%'; };
  async function set(value) {
    range.value = value;
    fill();
    await tap('volume', Number(value));
    dragging = false;
  }
  range.oninput = () => { dragging = true; fill(); };
  range.onchange = () => set(range.value);
  add(card, add(el('div', 'slide'), step('quiet', 'Volume down', -6), range, step('loud', 'Volume up', 6)),
    add(el('div', 'rounds'), mute, round('media/previous', 'previous', 'Previous track'),
      round('media/playpause', 'playpause', 'Play or pause'), round('media/next', 'next', 'Next track'), mic));
  return { card, dragging: () => dragging, draw(s) {
    if (!dragging && s.volume !== null) {
      range.value = s.volume;
      fill();
    }
    range.disabled = s.volume === null;
    card.classList.toggle('muted', s.muted);
    mute.classList.toggle('on', s.muted);
    mute.setAttribute('aria-label', s.muted ? 'Unmute sound' : 'Mute sound');
    mic.classList.toggle('on', s.micOff);
    if (s.micOff !== micOff) mic.replaceChild(icon(s.micOff ? 'micoff' : 'mic'), mic.firstChild);
    micOff = s.micOff;
    mic.setAttribute('aria-label', s.micOff ? 'Turn the microphone on' : 'Mute microphone');
  } };
}

function appTile(label, src, node) {
  const img = el('img');
  img.alt = '';
  img.src = src;
  return add(node, img, el('span', '', label));
}

function showNeed(n) {
  need = n;
  if (!sessions) return;
  sessions.badge.textContent = n;
  sessions.badge.hidden = !n;
  sessions.link.setAttribute('aria-label', n ? 'Sessions, ' + n + (n === 1 ? ' needs you' : ' need you') : 'Sessions');
}

// One request at a time: the next is only planned once this one has ended.
async function poll() {
  if (polling || document.visibilityState !== 'visible') return;
  clearTimeout(pollTimer);
  polling = true;
  // No AbortController in Chrome 56: a slow request loses the badge, but is still waited for.
  const slow = setTimeout(() => showNeed(0), 8000);
  try {
    const res = await fetch('/api/deck', { credentials: 'same-origin', cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const n = (await res.json()).sessions.filter((s) => s.state === 'needs_you').length;
    if (n > known && navigator.vibrate) navigator.vibrate(200);
    known = n;
    showNeed(n);
    // The server is back, or it answers while the error screen is up.
    if (down || !shown) load(true);
    down = false;
  } catch (e) {
    down = true;
    showNeed(0);
  }
  clearTimeout(slow);
  polling = false;
  pollTimer = setTimeout(poll, 4000);
}

function build(s) {
  view.textContent = '';
  const left = el('div', 'side');
  const right = el('div', 'side');
  const snips = el('section', 'snips');
  s.snip.forEach((b, i) => add(snips, press(add(el('button', 'snip' + (i ? ' second' : '')), icon(b.icon),
    add(el('div'), el('b', '', b.label), el('small', '', b.note))), b)));
  sound = soundCard();
  add(left, el('h1', '', 'Mac Deck'), snips, sound.card);

  const apps = el('section', 'card grid');
  const deck = el('a', 'app');
  deck.href = '/claude';
  add(apps, appTile('Sessions', '/icon.png', deck));
  deck.firstChild.className = 'own';
  sessions = { link: deck, badge: el('b', 'badge') };
  add(deck, sessions.badge);
  showNeed(need);
  s.apps.forEach((b) => add(apps, press(appTile(b.label.replace(/^Microsoft |^Visual Studio /, '').replace(/^Code$/, 'VS Code'), '/api/mac/icon?app=' + encodeURIComponent(b.label), el('button', 'app')), b)));
  const tools = el('section', 'card grid');
  s.buttons.forEach((b) => add(tools, press(add(el('button', 'app'), add(el('i', b.color), icon(b.icon)), el('span', '', b.label)), b)));
  add(right, el('h2', '', 'Apps'), apps, el('h2', '', 'Controls'), tools);
  if (s.shortcuts.length) {
    const list = el('section', 'card list');
    s.shortcuts.forEach((name) => {
      const go = async () => { if (await tap('shortcut/' + name)) say('Started. It may ask something on the Mac.'); };
      const b = add(el('button'), add(el('i', 'pink'), icon('shortcut')), el('span', '', name), icon('arrow'));
      b.onclick = () => ask(name, 'Run this Apple Shortcut on the Mac?', 'Run', go);
      add(list, b);
    });
    add(right, el('h2', '', 'Apple Shortcuts'), list);
  }
  add(view, left, right);
}

// quiet: a refresh nobody asked for, so it raises no toast.
async function load(quiet) {
  if (reading) return;
  const before = changes;
  let s;
  try { s = await api(); } catch (e) { s = { error: 'No answer from the Mac.' }; }
  if (changes !== before) return; // the next refresh will do
  if (s.error) {
    if (shown) {
      if (!quiet) say(s.error);
      return;
    }
    // Built once, so that the button keeps the keyboard focus.
    if (lost) {
      lost.textContent = s.error;
      return;
    }
    view.textContent = '';
    lost = el('p', '', s.error);
    const retry = el('button', 'retry', 'Try again');
    retry.onclick = () => load();
    add(view, add(el('div', 'lost'), el('h1', '', 'Mac Deck'), lost, retry));
    return;
  }
  const list = JSON.stringify([s.snip, s.apps, s.buttons, s.shortcuts]);
  // New buttons wait while a sheet is open or the slider is dragged.
  if (list !== shown && sheet.hidden !== false && !(sound && sound.dragging())) {
    build(s);
    shown = list;
  }
  sound.draw(s);
}

// A tap leaves no focus ring; the keyboard keeps its own.
document.addEventListener('pointerdown', () => document.body.classList.add('pointer'));
document.addEventListener('keydown', () => document.body.classList.remove('pointer'));
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  load();
  poll();
});
load();
poll();
// The phone stays awake: what changes on the Mac must show without a visibility event.
setInterval(() => { if (document.visibilityState === 'visible') load(true); }, 10000);
