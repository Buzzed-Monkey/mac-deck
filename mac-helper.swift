// Compiled by deck.mjs into "Mac Deck Keys.app", so macOS can let this app alone press keys.
//   icon <app name> <png file>
//   keys <flags> <key code> <status file>     media <media key> <status file>
import AppKit

let args = CommandLine.arguments

func icon(_ name: String, _ file: String) -> Bool {
  let folders = ["/Applications", "/System/Applications", "/System/Applications/Utilities", "/System/Library/CoreServices", NSHomeDirectory() + "/Applications"]
  guard let path = folders.map({ "\($0)/\(name).app" }).first(where: FileManager.default.fileExists),
    let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 216, pixelsHigh: 216, bitsPerSample: 8, samplesPerPixel: 4,
      hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0) else { return false }
  NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
  NSWorkspace.shared.icon(forFile: URL(fileURLWithPath: path).resolvingSymlinksInPath().path).draw(in: NSRect(x: 0, y: 0, width: 216, height: 216))
  NSGraphicsContext.current?.flushGraphics()
  return (try? rep.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: file), options: .atomic)) != nil
}

func finish(_ state: String, _ file: String) -> Never {
  try? state.write(toFile: file, atomically: true, encoding: .utf8)
  exit(0)
}

func press(_ events: [CGEvent?], _ file: String) -> Never {
  // The request shows the macOS permission window the first time.
  guard CGPreflightPostEventAccess() || CGRequestPostEventAccess() else { finish("no-access", file) }
  for event in events {
    event?.post(tap: .cghidEventTap)
    usleep(20000)
  }
  finish("done", file)
}

if args.count == 4, args[1] == "icon" { exit(icon(args[2], args[3]) ? 0 : 1) }
if args.count == 5, args[1] == "keys", let flags = UInt64(args[2]), let code = UInt16(args[3]) {
  press([true, false].map { down in
    let event = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down)
    event?.flags = CGEventFlags(rawValue: flags)
    return event
  }, args[4])
}
if args.count == 4, args[1] == "media", let key = Int(args[2]) {
  press([0xA, 0xB].map { state in
    NSEvent.otherEvent(with: .systemDefined, location: .zero, modifierFlags: NSEvent.ModifierFlags(rawValue: UInt(state << 8)),
      timestamp: 0, windowNumber: 0, context: nil, subtype: 8, data1: key << 16 | state << 8, data2: -1)?.cgEvent
  }, args[3])
}
exit(2)
