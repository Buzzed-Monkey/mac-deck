# Mac Deck

An old Android phone as a deck of buttons for your Mac: screenshots, sound, music, apps, folders, sites, lock and
sleep. It also shows your Claude Code sessions, and lets you answer their questions and permission prompts.

Needs Node 22+, `adb`, the Xcode command line tools (`swiftc`), and a phone with USB debugging on. Dictation,
and only dictation, also needs macOS 26 or later. No dependencies, no build step.

    node deck.mjs install       # start at login, Claude status line + permission hook, keep phone awake on charge
    node deck.mjs open          # pair and open Mac Deck in Chrome on the phone
    node deck.mjs open claude   # open the Claude sessions page
    node deck.mjs uninstall     # undo all of the above

To start in full screen, choose Add to Home screen in Chrome's menu once, on each page you use.

`node --test` runs the checks.

**Anyone holding the unlocked phone can press these buttons and approve Claude's commands on this Mac.** The server
listens on 127.0.0.1 only; the phone reaches it through `adb reverse`, or over home Wi-Fi as below. The key lives in
`~/.mac-deck/key`. To revoke a paired browser, delete that file and restart the server:

    launchctl kickstart -k gui/$(id -u)/com.mac-deck

To pair the phone again, connect it by USB and run `node deck.mjs open`. A new key does not revoke the SSH key
used over [home Wi-Fi](#home-wi-fi); `node deck.mjs wifi off` does that.

## Buttons

Edit `mac-deck.json` to change the buttons; no restart needed. It holds three lists:

- `snip`: the large buttons at the top, each with `label`, `note` (the line under the label), `icon` and `run`.
- `apps`: app names, such as `"Safari"`. Each shows the app's own icon.
- `buttons`: the controls, each with `label`, `icon`, `color` and `run`.

For example, one entry in `buttons`:

    { "label": "Documents", "icon": "folder", "color": "green", "run": { "open": "~/Documents" } }

A button's `run` is one of `app`, `open` (a path or a site, starting with `http://`, `https://`, `~/` or `/`),
`project` (opens in VS Code), `keys` (such as `cmd+shift+4`; the keys allowed are in `mac.mjs`) or `do`
(`lock`, `sleep`). In `snip` and `buttons`, `ask` is optional text that adds a confirmation. Labels, and app
names, must be unique within their list.

- Icons: `snip`, `copyarea`, `lock`, `moon`, `windows`, `search`, `copy`, `paste`, `download`, `folder`, `play`,
  `globe`, `code`, `mic`, `micoff`, `quiet`, `loud`, `mute`, `playpause`, `previous`, `next`, `shortcut`, `arrow`.
  Any other name shows the `shortcut` icon.
- Colours: `blue`, `indigo`, `orange`, `red`, `green`, `pink`. Anything else is grey.

Everything made in the Mac's Shortcuts app is listed by itself.

The phone can only name a button, never send a command. Buttons that press keys, and the music buttons, use
`Mac Deck Keys.app`, which must be allowed once under Accessibility. Lock turns the screen off, which locks this
Mac only if macOS asks for the password immediately.

The **Sessions** button opens the Claude page, at `/claude`.

## Claude sessions

### Answering Claude

When Claude asks for something, the session shows **needs you**. Open it to find a card. If several prompts are
waiting, they come one at a time, oldest first.

- A permission request offers **Allow once** or **Deny**. There is no "always allow" from the phone.
- A plan offers **Approve plan** or **Keep planning**.
- A question shows its options, some of which allow several picks, and a box for your own answer. **Send answer**
  works once every question has one. **Don't answer** tells Claude that you chose not to.

**Deny** and **Keep planning** take an optional reason, which tells Claude what to do instead. Permission and plan
cards show the tool's whole input. Characters that could hide or reorder text, in a command for example, are
written as `\u` codes. Taps are ignored for a moment after a card appears.

The dialog on the Mac stays usable. If you answer there, the card leaves the phone within a few seconds. The hook
waits up to 12 hours for the phone. If the server is down or the hook fails, answer on the Mac as usual.
**Answer this one on the Mac** means that Claude is waiting, but the server holds no prompt from that session to
put on a card.

### Replies and dictation

Open a session on the phone, type in the box at the bottom and tap **Send**. To dictate, hold **Hold to
talk** and speak into the phone. On release the words appear in the box, where you can fix them or hold
again to add more. The **EN**/**FR** button sets the language you speak.

The recording goes to this Mac only, where macOS turns it into text offline (macOS 26 or later) and the
file is deleted. `Mac Deck Send.app` in `~/.mac-deck` puts the text in the session's Terminal tab,
which can stay in the background, and needs permission to control Terminal. To change it, edit
`send-helper.js`, delete the app, run install again and allow it again. Sessions outside the Terminal app
are not supported. One recording lasts two minutes at most. Claude sees messages over about 800
characters as pasted text.

In a session, a filled label and a box mark **your prompt**, white text marks the **answer**, and dim text on a
dashed line is Claude's **thinking**: notes and tool calls on the way. Claude does not save all of its thinking.

### Sessions, skills and the agent graph

- **New session** lists the folders you already trust in Claude. Picking one opens a Terminal window on the
  Mac with Claude in it. Other folders are left out, because Claude would open on a trust question the phone
  cannot show.
- **X** in a session closes it after a confirmation. The conversation is kept: `claude --resume`.
- **/** next to the reply box lists that session's skills, most used first. Picking one puts it in the box.
  Skills that only you can start, and built-in commands, are not listed, but can be typed.
- **Agent graph** shows the open sessions, their running agents, what each is doing and on which model.

### Status colours

amber **needs you**, blue **finished**, green **working**, grey-green **idle**, red **failed**, violet **done**
and grey **stopped** (background sessions). A session is finished when Claude's answer is ready and you have not
looked yet. Opening it on the phone, or clicking its Terminal window on the Mac, makes it idle.

### Model, mode and clear

The button beside **/** carries the name of the session's model and opens these three:

- **Model** types `/model` in the session. As on the Mac, this also changes the default for new sessions, and
  in the middle of a chat Claude re-reads all of it. An agent keeps the model it was started with.
- **Mode** presses Shift+Tab until the Terminal window shows the mode you picked. Bypass permissions is not offered.
- **Clear** types `/clear`. The phone follows to the new, empty chat; the old one is in `claude --resume`.

Model and clear wait until Claude has finished. A half-typed message on the Mac is set aside first (Claude shows
"draft stashed") and comes back after the next message, or with Ctrl+S.

## Home Wi-Fi

    node deck.mjs wifi '<public key>'   # let one phone in over this Wi-Fi network
    node deck.mjs wifi off              # close it again and go back to USB

This runs a second `sshd`, separate from macOS Remote Login, on this Mac's Wi-Fi address and port 4748.
It accepts only that key, only from the same /24 network, and only to reach the dashboard: no password,
no terminal, no other port. It does not listen on any other network, VPNs included. Never forward port 4748 on the router.

On the phone, in ConnectBot (F-Droid): create an Ed25519 key that loads at startup, and copy its public
half. Add the host `<user>@<Mac address>:4748` with Stay connected on and Start shell session off, then
the local port forward `4747` to `localhost:4747`. Check the fingerprint the command prints before accepting.

Reserve the Mac's address in the router. If it changes, run the command again and edit the host.
While this is on, the server leaves the USB link alone, because both would claim the phone's port 4747.
With ConnectBot closed and the cable in, `deck.mjs open` sets up USB by hand.

## When something fails

Look in `~/.mac-deck`: `server.log` for the server, `ssh.log` for the Wi-Fi `sshd`.

## Limits

- Usage limits update only when an interactive Claude Code session replies.
- A prompt without a hook is answered on the Mac.
- While the server runs, the Mac stays awake on mains power (the screen still turns off). It still sleeps on
  battery or with the lid closed, and the phone then loses the link. If it stays lost, open **Mac** in
  ConnectBot, then the three-dot menu, then **Reconnect**.
- The first read of a transcript covers its last 32 MB, and the feed shows the last 150 items.
- Wi-Fi needs the SSH app: Android 7.1 refuses `adb reverse` over Wi-Fi.
- Reduced-motion settings are honoured from Chrome 74; older phones always animate.

Settings: `DECK_PORT` (4747), `DECK_HOME` (~/.mac-deck), `CLAUDE_CONFIG_DIR` (~/.claude),
`DECK_NO_ADB=1` to run the server without touching the phone. `install` captures the ones that are set for the
login server; to change them, run `install` again with the new values. The hook and status line do not get that copy:
export `DECK_PORT` and `DECK_HOME` in the shell that runs Claude. Keep your settings exported for other `deck.mjs`
commands too.
The server's `PATH` includes the folders where `install` found `claude` and `adb`; if they move, run `install` again.

## License

MIT, see `LICENSE`. The VT323 font has its own, the SIL Open Font License: `public/VT323-OFL.txt`.
