import AppKit
import ApplicationServices

// Explicit native fallback only. Primary reads use SQLCipher; primary sends use CDP.
// Never executes caller-supplied JavaScript, alters the database, or enables a debug port.
struct Request: Decodable {
    var operation: String
    var conversationId: String?
    var isSelf: Bool?
    var title: String?
    var headerTitle: String?
    var text: String?
    var file: String?
}
struct Failure: Error { let message: String }
func fail(_ message: String) throws -> Never { throw Failure(message: message) }
func attr(_ el: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(el, name as CFString, &value) == .success ? value : nil
}
func string(_ el: AXUIElement, _ name: String) -> String { attr(el, name) as? String ?? "" }
func clean(_ text: String) -> String {
    text.unicodeScalars.filter { !(0x2066...0x2069).contains($0.value) }.map(String.init).joined()
}
func elements(_ root: AXUIElement, includeRows: Bool = false) -> [AXUIElement] {
    var result: [AXUIElement] = [], visited = 0
    func visit(_ el: AXUIElement, _ depth: Int) {
        if depth > 60 || visited >= 4000 { return }; visited += 1
        let role = string(el, kAXRoleAttribute)
        if !includeRows && ["AXTable", "AXList", "AXRow"].contains(role) { return }
        result.append(el)
        for child in attr(el, kAXChildrenAttribute) as? [AXUIElement] ?? [] { visit(child, depth + 1) }
    }
    visit(root, 0)
    return result
}
func click(_ el: AXUIElement, _ app: NSRunningApplication) throws {
    guard app.isActive, let position = attr(el, kAXPositionAttribute), let size = attr(el, kAXSizeAttribute), CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID() else { try fail("Verified control unavailable. No send attempted.") }
    var point = CGPoint.zero, dimensions = CGSize.zero
    guard AXValueGetValue(position as! AXValue, .cgPoint, &point), AXValueGetValue(size as! AXValue, .cgSize, &dimensions), dimensions.width > 0, dimensions.height > 0 else { try fail("Invalid control bounds.") }
    point.x += dimensions.width / 2; point.y += dimensions.height / 2
    for type in [CGEventType.leftMouseDown, .leftMouseUp] {
        guard let event = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: .left) else { try fail("Cannot select recipient.") }
        event.post(tap: .cghidEventTap)
    }
    RunLoop.current.run(until: Date().addingTimeInterval(0.4))
}
func key(_ code: CGKeyCode, _ flags: CGEventFlags, _ app: NSRunningApplication) throws {
    guard app.isActive else { try fail("Signal lost focus. No further action taken.") }
    for down in [true, false] {
        guard let event = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down) else { try fail("Cannot create keyboard event.") }
        event.flags = flags
        event.postToPid(app.processIdentifier)
    }
    RunLoop.current.run(until: Date().addingTimeInterval(0.15))
}
func paste(_ app: NSRunningApplication, _ write: (NSPasteboard) -> Bool) throws {
    let board = NSPasteboard.general
    var saved: [NSPasteboardItem] = []
    for item in board.pasteboardItems ?? [] {
        let copy = NSPasteboardItem()
        for type in item.types {
            guard let data = item.data(forType: type) else { try fail("Clipboard contains an unsaveable item. Nothing replaced.") }
            copy.setData(data, forType: type)
        }
        saved.append(copy)
    }
    board.clearContents()
    guard write(board) else { board.clearContents(); if !saved.isEmpty { board.writeObjects(saved) }; try fail("Cannot populate temporary clipboard.") }
    let ourChange = board.changeCount
    defer {
        // Do not overwrite a clipboard update made by the user or another application.
        if board.changeCount == ourChange { board.clearContents(); if !saved.isEmpty { board.writeObjects(saved) } }
    }
    try key(9, .maskCommand, app) // Paste, not keystroke text. Newlines cannot submit.
    RunLoop.current.run(until: Date().addingTimeInterval(0.3))
}
func pasteText(_ text: String, _ app: NSRunningApplication) throws { try paste(app) { $0.setString(text, forType: .string) } }
func unique(_ choices: [AXUIElement], _ label: String) throws -> AXUIElement {
    guard choices.count == 1 else { try fail("Expected one \(label); found \(choices.count). No send attempted.") }
    return choices[0]
}
func waitFor(_ seconds: Double, _ predicate: () -> AXUIElement?) -> AXUIElement? {
    let end = Date().addingTimeInterval(seconds)
    repeat { if let found = predicate() { return found }; RunLoop.current.run(until: Date().addingTimeInterval(0.2)) } while Date() < end
    return nil
}
func run(_ request: Request) throws -> [String: Any] {
    let trusted = AXIsProcessTrusted()
    let running = NSRunningApplication.runningApplications(withBundleIdentifier: "org.whispersystems.signal-desktop")
    if request.operation == "status" { return ["accessibilityTrusted": trusted, "signalRunning": !running.isEmpty, "transport": "native"] }
    guard request.operation == "send" || request.operation == "open" else { try fail("Unsupported UI operation.") }
    guard trusted, running.count == 1 else { try fail("Signal must be running with Accessibility permission granted to the executing host.") }
    guard let id = request.conversationId, UUID(uuidString: id) != nil, let title = request.title, !title.isEmpty else { try fail("Missing verified recipient.") }
    let app = running[0], root = AXUIElementCreateApplication(running[0].processIdentifier)
    app.activate(options: []); RunLoop.current.run(until: Date().addingTimeInterval(0.4))
    guard (attr(root, kAXWindowsAttribute) as? [AXUIElement] ?? []).count == 1 else { try fail("Close extra Signal windows/dialogs before sending.") }
    try key(3, .maskCommand, app)
    guard let search = waitFor(5, { elements(root).first { string($0, kAXRoleAttribute) == "AXTextField" && string($0, kAXDescriptionAttribute) == "Search" } }) else { try fail("Global search unavailable. No send attempted.") }
    guard AXUIElementSetAttributeValue(search, kAXFocusedAttribute as CFString, kCFBooleanTrue) == .success else { try fail("Cannot focus search.") }
    try key(0, .maskCommand, app)
    let query = request.isSelf == true ? "Note to Self" : title
    try pasteText(query, app)
    guard string(search, kAXValueAttribute) == query else { try fail("Search mismatch. No send attempted.") }
    guard let result = waitFor(5, {
        let label = "Chat with " + title
        let matches = elements(root, includeRows: true).filter { string($0, kAXRoleAttribute) == "AXButton" && (clean(string($0, kAXDescriptionAttribute)) == label || clean(string($0, kAXDescriptionAttribute)).hasPrefix(label + ",")) }
        return matches.count == 1 ? matches[0] : nil
    }) else { try fail("Unique native recipient unavailable. No send attempted.") }
    try click(result, app)
    func header() -> AXUIElement? {
        let expected = request.headerTitle ?? title
        let allowed = expected == "Note to Self" ? [expected, "Note to Self\u{00A0} Official chat"] : [expected]
        let matches = elements(root).filter { string($0, kAXRoleAttribute) == "AXButton" && allowed.contains(clean(string($0, kAXTitleAttribute))) }
        return matches.count == 1 ? matches[0] : nil
    }
    guard waitFor(5, { header() }) != nil else { try fail("Conversation header does not match the verified recipient. No send attempted.") }
    if request.operation == "open" { return ["opened": true, "headerVerified": true, "transport": "native"] }
    let text = request.text ?? ""
    guard !text.isEmpty || request.file != nil else { try fail("Missing message text or attachment.") }
    let controls = elements(root)
    let editor = try unique(controls.filter { string($0, kAXRoleAttribute) == "AXTextArea" }, "message composer")
    let emptyValue = string(editor, kAXValueAttribute)
    // Chromium exposes the empty contenteditable's placeholder as AXValue "Message\n".
    // The recording control and absence of Send distinguish this from a literal draft.
    let hasSend = controls.contains { string($0, kAXDescriptionAttribute) == "Send message" }
    let hasRecording = controls.contains { string($0, kAXDescriptionAttribute) == "Start recording voice message" }
    guard emptyValue.isEmpty || (emptyValue == "Message\n" && hasRecording && !hasSend) else { try fail("Existing draft found. Refusing to replace or send it.") }
    let unsafe = controls.contains {
        let description = string($0, kAXDescriptionAttribute).lowercased()
        return description == "close" || description.contains("remove attachment") || description.contains("cancel reply") || description.contains("cancel edit") || description.contains("remove quote")
    }
    guard !unsafe else { try fail("Existing attachment, reply, or edit context found. Resolve it in Signal first.") }
    guard AXUIElementSetAttributeValue(editor, kAXFocusedAttribute as CFString, kCFBooleanTrue) == .success else { try fail("Cannot focus message composer.") }
    if let file = request.file {
        try paste(app) { board in
            board.writeObjects([NSURL(fileURLWithPath: file)])
        }
        guard waitFor(10, {
            let removals = elements(root).filter { string($0, kAXRoleAttribute) == "AXButton" && ["remove attachment", "close"].contains(string($0, kAXDescriptionAttribute).lowercased()) }
            return removals.count == 1 ? removals[0] : nil
        }) != nil else { try fail("Expected one staged attachment. Draft left unsent; inspect Signal.") }
    }
    if !text.isEmpty { try pasteText(text, app) }
    let composed = string(editor, kAXValueAttribute)
    guard text.isEmpty ? composed == emptyValue : (composed == text || composed == text + "\n") else { try fail("Composer text did not exactly match. Draft left unsent; inspect it in Signal.") }
    let staged = elements(root).filter { string($0, kAXRoleAttribute) == "AXButton" && ["remove attachment", "close"].contains(string($0, kAXDescriptionAttribute).lowercased()) }
    guard staged.count == (request.file == nil ? 0 : 1) else { try fail("Attachment or reply context changed. Draft left unsent.") }
    guard app.isActive, header() != nil else { try fail("Signal recipient or focus changed. Draft left unsent.") }
    guard (attr(editor, kAXFocusedAttribute) as? Bool) == true else { try fail("Composer lost focus. Draft left unsent.") }
    try key(36, .maskCommand, app) // Signal's documented Command-Return send shortcut. Exactly once.
    return ["sendSubmitted": true, "headerVerified": true, "transport": "native"]
}
do {
    let request = try JSONDecoder().decode(Request.self, from: FileHandle.standardInput.readDataToEndOfFile())
    let result = try run(request)
    print(String(data: try JSONSerialization.data(withJSONObject: result, options: [.sortedKeys]), encoding: .utf8)!)
} catch {
    let message = (error as? Failure)?.message ?? "Native Signal UI operation failed. No automatic retry; inspect Signal and local history."
    FileHandle.standardError.write(Data((message + "\n").utf8)); exit(1)
}
