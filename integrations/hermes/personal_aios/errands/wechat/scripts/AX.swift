// AXTextArea titles, message-list titles and write/read-back adapted from
// jsf9789/wechat-bridge-mac (MIT); see ../references/wechat-bridge-mac-LICENSE.
import AppKit
import ApplicationServices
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
func readableChildren(_ element: AXUIElement) throws -> [AXUIElement] {
    var value: CFTypeRef?
    let status = AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &value)
    if status == .attributeUnsupported || status == .noValue { return [] }
    try require(status == .success, "WECHAT_INPUT_READ_FAILED")
    guard let children = value as? [AXUIElement] else { throw Failure.message("WECHAT_INPUT_READ_FAILED") }
    return children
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
