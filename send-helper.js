// Compiled into "Claude Deck Send.app" by deck.mjs, so macOS can let this app alone control Terminal.
// Arguments: a session's tty, a file with the text, and what to do with it: send, model or mode.
// Works while the tab is in the background.
ObjC.import('Foundation');

function run() {
  const args = ObjC.deepUnwrap($.NSProcessInfo.processInfo.arguments);
  const at = args.findIndex((a) => a.startsWith('/dev/ttys'));
  if (at < 0) return;
  const [tty, file, action] = args.slice(at);
  let state;
  try { state = act(tty, file, action); } catch (e) { state = e.errorNumber === -1743 ? 'no-access' : 'error: ' + e; }
  $(state).writeToFileAtomicallyEncodingError(file + '.status', true, $.NSUTF8StringEncoding, null);
}

function act(tty, file, action) {
  const terminal = Application('Terminal');
  if (!terminal.running()) return 'no-tab';
  const tab = find(terminal, tty);
  if (!tab) return 'no-tab';
  // Types into the tab. False when the server deleted the file to cancel, for instance because a prompt opened.
  // doScript adds a Return, which would submit a draft on the Mac: Ctrl+S makes Claude set the draft aside first.
  const type = (keys) => {
    const text = read(file);
    if (text === null) return false;
    terminal.doScript((hasDraft(tab.contents()) ? '\u0013' : '') + keys(text), { in: tab });
    return true;
  };
  if (action === 'mode') return switchMode(tab, type, read(file));
  // Marked as a paste, so the Return submits it whatever its length.
  if (!type((text) => '\u001b[200~' + text + '\u001b[201~')) return 'cancelled';
  if (action === 'model') confirmModel(terminal, tab);
  return 'done';
}

function read(file) {
  const text = $.NSString.stringWithContentsOfFileEncodingError(file, $.NSUTF8StringEncoding, null);
  return text.isNil() ? null : text.js;
}

const MODES = ['manual', 'accept edits', 'plan', 'auto']; // the order Shift+Tab goes through

const lastLines = (screen, n) => screen.split('\n').filter((l) => l.trim()).slice(-n);

// The mode in the line under Claude's input box, or '' when it is not on screen.
function modeOn(screen) {
  const found = lastLines(screen, 8).map((l) => /^\s*\S+\s+(manual|accept edits|plan|auto|bypass permissions)( mode)? on\b/.exec(l)).filter(Boolean);
  return found.length ? found[found.length - 1][1] : '';
}

// Suggested text counts too, which is harmless: Ctrl+S does nothing on an empty box.
function hasDraft(screen) {
  const prompts = lastLines(screen, 20).filter((l) => /^\s*\u276f/.test(l));
  return prompts.length > 0 && prompts[prompts.length - 1].replace(/^\s*\u276f/, '').trim() !== '';
}

// An empty target only reads the mode.
function switchMode(tab, type, target) {
  let now = modeOn(tab.contents());
  for (let tries = 0; now && target && now !== target && tries < 4; tries += 1) {
    const presses = (MODES.indexOf(target) - MODES.indexOf(now) + MODES.length) % MODES.length;
    if (!type(() => '\u001b[Z'.repeat(MODES.includes(now) ? presses : 1))) return 'cancelled';
    const before = now;
    for (let i = 0; i < 20 && (now === before || !now); i += 1) {
      delay(0.1);
      now = modeOn(tab.contents());
    }
  }
  return now ? 'mode:' + now : 'no-mode';
}

// With a conversation open, Claude first asks whether to re-read it with the new model.
function confirmModel(terminal, tab) {
  for (let i = 0; i < 20; i += 1) {
    delay(0.1);
    const lines = lastLines(tab.contents(), 15).join('\n');
    if (/Switch model\?/.test(lines) && /\u276f.*Yes, switch/.test(lines)) return terminal.doScript('', { in: tab });
    if (/Set model to|Kept model as/.test(lines)) return null;
  }
  return null;
}

function find(terminal, tty) {
  for (const w of terminal.windows()) {
    let tabs;
    try { tabs = w.tabs(); } catch (e) { continue; } // settings windows have no tabs
    // A finished tab keeps its old tty, which macOS then gives to a new one.
    for (const t of tabs) if (t.tty() === tty && t.processes().length) return t;
  }
  return null;
}
