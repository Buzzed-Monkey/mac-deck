# Claude Deck

An old Android phone as a command center for Claude Code on this Mac: sessions, subagents, usage
limits, and answering questions, permission prompts and plans.

Needs Node 22+, `adb`, and a phone with USB debugging on. No dependencies, no build step.

    node deck.mjs install     # status line + permission hook, start at login, keep phone awake on charge
    node deck.mjs open        # pair and open the page in Chrome on the phone
    node deck.mjs uninstall   # undo all of the above

To start in full screen, choose Add to Home screen in Chrome's menu once, then open the Deck icon.
`deck.mjs open` is for pairing; it opens a normal tab.

`node --test` runs the checks.

**Anyone holding the unlocked phone can approve commands on this Mac.** The server listens on
127.0.0.1 only; the phone reaches it through `adb reverse`. The key lives in `~/.claude-deck/key`.
Delete that file and restart the server to revoke a paired browser.

## Dictation

Open a session on the phone and hold **Hold to talk**: the Mac brings that Terminal tab to the front and
holds Space there, which is Claude Code's own push-to-talk (`/voice hold`), using the Mac's mic. Release,
then tap **Send**. `Claude Deck Mic.app` in `~/.claude-deck` presses the keys and needs Accessibility and
Terminal automation permission. To change it, edit `mic-helper.js`, delete the app, run install again and
grant the permission again. Sessions outside the Terminal app are not supported.

## Limits

- Usage limits update only when an interactive Claude Code session replies.
- A question typed as plain text, or any prompt without a hook, is answered on the Mac.
- The first read of a transcript covers its last 32 MB, and the feed shows the last 150 items.
- USB only: Android 7.1 refuses `adb reverse` over Wi-Fi.
- Reduced-motion settings are honoured from Chrome 74; older phones always animate.

Settings: `DECK_PORT` (4747), `DECK_HOME` (~/.claude-deck), `CLAUDE_CONFIG_DIR` (~/.claude),
`DECK_NO_ADB=1` to run the server without touching the phone.
