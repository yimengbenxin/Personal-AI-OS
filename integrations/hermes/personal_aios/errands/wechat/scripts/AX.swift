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
// One WeChat window read on-device: the chat header (right of the chat list, within the top 70 points)
// and the latest visible message lines. Shared by the passive read and the send/read transaction's title check.
func chatObservation(_ window: [String: Any]) throws -> [String: Any] {
    guard let id = window[kCGWindowNumber as String] as? CGWindowID,
          let bounds = window[kCGWindowBounds as String] as? [String: CGFloat],
          let width = bounds["Width"], let height = bounds["Height"] else {
        throw Failure.message("WECHAT_WINDOW_NOT_VISIBLE")
    }
    let lines = try recognizedWindowText(id).filter { $0.box.minX * width > width * 0.3 }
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
