// Compiled into "Claude Deck Mic.app" by deck.mjs, so macOS can grant key presses to this app alone.
// Arguments: hold|send, the session's tty, and a file. "hold" presses Space in that Terminal tab for as
// long as the file exists and is fresh, which is Claude Code's own push-to-talk. "send" presses Return.
ObjC.import('Cocoa');
ObjC.import('ApplicationServices');

const SPACE = 49;
const RETURN = 36;
const STALE_S = 3;

function run() {
  const args = ObjC.deepUnwrap($.NSProcessInfo.processInfo.arguments);
  const at = args.findIndex((a) => a === 'hold' || a === 'send');
  if (at < 0) return;
  const [action, tty, file] = args.slice(at);
  const report = (state) => $(state).writeToFileAtomicallyEncodingError(file + '.status', true, $.NSUTF8StringEncoding, null);
  try {
    report(work(action, tty, file, report));
  } catch (e) {
    report('error: ' + e);
  }
}

function work(action, tty, file, report) {
  const ask = $.NSDictionary.dictionaryWithObjectForKey(true, 'AXTrustedCheckOptionPrompt');
  if (!$.AXIsProcessTrustedWithOptions(ask)) return 'no-access';
  const terminal = Application('Terminal');
  if (!terminal.running()) return 'no-tab';
  if (!select(terminal, tty)) return 'no-tab';
  const app = $.NSRunningApplication.runningApplicationsWithBundleIdentifier('com.apple.Terminal').objectAtIndex(0);
  const pid = app.processIdentifier;
  // Only ever type into this tab, and only while it is the one in front.
  const front = () => $.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier === pid
    && terminal.windows[0].selectedTab.tty() === tty;
  for (let i = 0; !front(); i += 1) {
    if (i === 20) return 'lost-focus';
    pause(0.1);
  }
  pause(0.15);
  const key = (code, down) => $.CGEventPostToPid(pid, $.CGEventCreateKeyboardEvent($(), code, down));
  if (action === 'send') {
    if (!fresh(file)) return 'done';
    key(RETURN, true);
    key(RETURN, false);
    return 'done';
  }
  if (!fresh(file)) return 'done';
  report('listening');
  let result = 'done';
  for (let i = 0; fresh(file); i += 1) {
    if (i % 5 === 0 && !front()) {
      result = 'lost-focus';
      break;
    }
    key(SPACE, true);
    pause(0.04);
  }
  key(SPACE, false);
  return result;
}

// Runs the run loop too, so the frontmost app stays up to date.
function pause(seconds) {
  $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(seconds));
}

function fresh(file) {
  const info = $.NSFileManager.defaultManager.attributesOfItemAtPathError(file, null);
  if (info.isNil()) return false;
  return -info.objectForKey($.NSFileModificationDate).timeIntervalSinceNow < STALE_S;
}

function select(terminal, tty) {
  for (const w of terminal.windows()) {
    let tabs;
    try { tabs = w.tabs(); } catch (e) { continue; } // settings windows have no tabs
    for (const t of tabs) {
      if (t.tty() !== tty) continue;
      if (w.miniaturized()) w.miniaturized = false;
      t.selected = true;
      w.index = 1;
      terminal.activate();
      return true;
    }
  }
  return false;
}
