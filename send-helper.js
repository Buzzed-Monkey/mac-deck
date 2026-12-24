// Compiled into "Claude Deck Send.app" by deck.mjs, so macOS can let this app alone control Terminal.
// Arguments: a session's tty and a file with the message. Works while the tab is in the background.
ObjC.import('Foundation');

function run() {
  const args = ObjC.deepUnwrap($.NSProcessInfo.processInfo.arguments);
  const at = args.findIndex((a) => a.startsWith('/dev/ttys'));
  if (at < 0) return;
  const [tty, file] = args.slice(at);
  let state;
  try { state = send(tty, file); } catch (e) { state = e.errorNumber === -1743 ? 'no-access' : 'error: ' + e; }
  $(state).writeToFileAtomicallyEncodingError(file + '.status', true, $.NSUTF8StringEncoding, null);
}

function send(tty, file) {
  const terminal = Application('Terminal');
  if (!terminal.running()) return 'no-tab';
  const tab = find(terminal, tty);
  if (!tab) return 'no-tab';
  // Read last: the server deletes the file to cancel, for instance when a permission prompt opens.
  const text = $.NSString.stringWithContentsOfFileEncodingError(file, $.NSUTF8StringEncoding, null);
  if (text.isNil()) return 'cancelled';
  // Marked as a paste, so the Return that doScript adds submits it whatever its length.
  terminal.doScript('\u001b[200~' + text.js + '\u001b[201~', { in: tab });
  return 'done';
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
