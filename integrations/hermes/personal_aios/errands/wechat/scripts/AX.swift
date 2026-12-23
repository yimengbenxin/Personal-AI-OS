// AXTextArea titles, message-list titles and write/read-back adapted from
// jsf9789/wechat-bridge-mac (MIT); see ../references/wechat-bridge-mac-LICENSE.
import AppKit
import ApplicationServices
import Vision
import Darwin
func attr(_ element: AXUIElement, _ name: String) -> AnyObject? {
    var value: CFTypeRef?
    AXUIElementCopyAttributeValue(element, name as CFString, &value)
    return value
}
func string(_ element: AXUIElement, _ name: String) -> String {
    attr(element, name) as? String ?? ""
}
// Only unsupported/no-value means unexposed. A failed AX read is not the N15 floor.
func readableText(_ element: AXUIElement, _ name: String) throws -> String? {
    var value: CFTypeRef?
    let status = AXUIElementCopyAttributeValue(element, name as CFString, &value)
    if status == .attributeUnsupported || status == .noValue { return nil }
    try require(status == .success, "WECHAT_INPUT_READ_FAILED")
    guard let text = value as? String else { throw Failure.message("WECHAT_INPUT_READ_FAILED") }
    return text
}
func descendants(_ root: AXUIElement) -> [AXUIElement] {
    var nodes = [root], index = 0
    while index < nodes.count {
        nodes += attr(nodes[index], kAXChildrenAttribute) as? [AXUIElement] ?? []
        index += 1
    }
    return nodes
}
func axWindows(_ app: NSRunningApplication) throws -> [AXUIElement] {
    try require(AXIsProcessTrusted(), "Accessibility permission required")
    let root = AXUIElementCreateApplication(app.processIdentifier)
    AXUIElementSetMessagingTimeout(root, 3)
    return attr(root, kAXWindowsAttribute) as? [AXUIElement] ?? []
}
func frame(_ element: AXUIElement) -> [String: Double] {
    var point = CGPoint.zero, size = CGSize.zero
    if let value = attr(element, kAXPositionAttribute) { AXValueGetValue(value as! AXValue, .cgPoint, &point) }
    if let value = attr(element, kAXSizeAttribute) { AXValueGetValue(value as! AXValue, .cgSize, &size) }
    return ["x": point.x, "y": point.y, "width": size.width, "height": size.height]
}
// Match the exact AXWindow corresponding to one CGWindow (title + frame within 2pt, unique); nil fails closed to OCR.
func matchedAXWindow(_ window: [String: Any]) -> AXUIElement? {
    guard let bounds = window[kCGWindowBounds as String] as? [String: CGFloat],
          let x = bounds["X"], let y = bounds["Y"], let width = bounds["Width"], let height = bounds["Height"],
          let app = try? wechat(), let candidates = try? axWindows(app) else { return nil }
    let title = window[kCGWindowName as String] as? String ?? ""
    let matches = candidates.filter { win in
        guard string(win, kAXTitleAttribute) == title else { return false }
        let box = frame(win)
        guard let ax = box["x"], let ay = box["y"], let aw = box["width"], let ah = box["height"] else { return false }
        return abs(ax - Double(x)) <= 2 && abs(ay - Double(y)) <= 2 &&
               abs(aw - Double(width)) <= 2 && abs(ah - Double(height)) <= 2
    }
    return matches.count == 1 ? matches[0] : nil
}
// Unique non-search chat input AXTextArea inside one matched WeChat AXWindow (e.g. WeChat 4.0.3.80).
func chatTextArea(in axWindow: AXUIElement) -> AXUIElement? {
    let inputs = descendants(axWindow).filter {
        let title = string($0, kAXTitleAttribute)
        return string($0, kAXRoleAttribute) == kAXTextAreaRole && !title.isEmpty && title != "搜索"
    }
    return inputs.count == 1 ? inputs[0] : nil
}
private func axMessageText(_ row: AXUIElement) -> String? {
    if let direct = [string(row, kAXTitleAttribute), string(row, kAXValueAttribute)]
        .map({ $0.trimmingCharacters(in: .whitespacesAndNewlines) }).first(where: { !$0.isEmpty }) {
        return direct
    }
    let nested = descendants(row).dropFirst().compactMap { node in
        [string(node, kAXTitleAttribute), string(node, kAXValueAttribute)]
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.first { !$0.isEmpty }
    }.joined(separator: " ")
    return nested.isEmpty ? nil : nested
}
private func axChatObservation(_ axWindow: AXUIElement, _ window: [String: Any],
                               _ bounds: [String: CGFloat], _ width: CGFloat, _ height: CGFloat) -> [String: Any]? {
    guard let input = chatTextArea(in: axWindow) else { return nil }
    let chatTitle = string(input, kAXTitleAttribute)
    let list = descendants(axWindow).first { string($0, kAXRoleAttribute) == "AXList" && string($0, kAXTitleAttribute) == "消息" }
    let rows = list.flatMap { attr($0, kAXChildrenAttribute) as? [AXUIElement] } ?? []
    let messages = rows.compactMap(axMessageText)
    return ["title": window[kCGWindowName as String] ?? "",
            "frame": ["x": bounds["X"] ?? 0, "y": bounds["Y"] ?? 0, "width": width, "height": height],
            "content_exposed": true, "chat_titles": [chatTitle],
            "recent_visible_messages": Array(messages.suffix(10))]
}
// One WeChat window read on-device: prefer the exact matched AX window (WeChat 4.0.x), falling back to Vision OCR
// (WeChat 4.1.15+ or read-only views without AXTextArea). Shared by passive read and send/read title verification.
func chatObservation(_ window: [String: Any]) throws -> [String: Any] {
    guard let id = window[kCGWindowNumber as String] as? CGWindowID,
          let bounds = window[kCGWindowBounds as String] as? [String: CGFloat],
          let width = bounds["Width"], let height = bounds["Height"] else {
        throw Failure.message("WECHAT_WINDOW_NOT_VISIBLE")
    }
    let axWindow = matchedAXWindow(window)
    if let axWindow, let observed = axChatObservation(axWindow, window, bounds, width, height) {
        return observed
    }
    let paneLeft = axWindow.flatMap { win in
        descendants(win).first { string($0, kAXRoleAttribute) == "AXList" && string($0, kAXTitleAttribute) == "消息" }
    }.flatMap { frame($0)["x"] }.map { CGFloat($0) - (bounds["X"] ?? 0) - 4 }
    let minX = max(width * 0.3, paneLeft ?? 0)
    let lines = try recognizedWindowText(id).filter { $0.box.minX * width > minX }
    // The chat name is the topmost row right of the chat list (leftmost on that row). A chat-list time or a time
    // divider can sit lower in the same band, left of the name; it must not become the title (RQ-312).
    let band = lines.filter { (1 - $0.box.maxY) * height < 70 }
    let headers = band.max { $0.box.maxY < $1.box.maxY }.map { top in
        band.filter { abs($0.box.midY - top.box.midY) < top.box.height / 2 }.sorted { $0.box.minX < $1.box.minX } } ?? []
    let messages = lines.filter { (1 - $0.box.maxY) * height >= 70 && $0.box.minY >= 0.25 }.sorted {
        $0.box.midY == $1.box.midY ? $0.box.minX < $1.box.minX : $0.box.midY > $1.box.midY
    }
    return ["title": window[kCGWindowName as String] ?? "",
            "frame": ["x": bounds["X"] ?? 0, "y": bounds["Y"] ?? 0, "width": width, "height": height],
            "content_exposed": !lines.isEmpty, "chat_titles": headers.first.map { [$0.text] } ?? [],
            "recent_visible_messages": messages.suffix(10).map { $0.text }]
}

// Capture a single window without activating it; Vision and the temporary image stay on the Mac.
func recognizedWindowText(_ id: CGWindowID) throws -> [(text: String, box: CGRect)] {
    let png = NSTemporaryDirectory() + "wechat-ocr-\(UUID().uuidString).png"
    let fd = open(png, O_CREAT | O_EXCL | O_WRONLY, 0o600)
    try require(fd >= 0, "WECHAT_SCREEN_CAPTURE_FAILED")
    close(fd)
    defer { try? FileManager.default.removeItem(atPath: png) }
    try process("/usr/sbin/screencapture", ["-x", "-o", "-l", String(id), png])
    guard let image = NSImage(contentsOfFile: png)?.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
        throw Failure.message("WECHAT_SCREEN_CAPTURE_FAILED")
    }
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.recognitionLanguages = ["zh-Hans", "en-US"]
    request.usesLanguageCorrection = false
    try VNImageRequestHandler(cgImage: image, options: [:]).perform([request])
    return (request.results ?? []).compactMap { observation in
        guard let text = observation.topCandidates(1).first?.string.trimmingCharacters(in: .whitespacesAndNewlines),
              !text.isEmpty else { return nil }
        return (text, observation.boundingBox)
    }
}
