import Foundation
import CoreFoundation
import Darwin

extension CGPoint { static var zero: CGPoint { CGPoint(x: 0, y: 0) } }
extension CGSize { static var zero: CGSize { CGSize(width: 0, height: 0) } }

// Fake only the macOS boundaries. The AX traversal/readback helpers are the
// production functions compiled from AX.swift by test_wechat_native_send.py.
let kAXRoleAttribute = "role", kAXTextAreaRole = "AXTextArea"
let kAXTitleAttribute = "title", kAXValueAttribute = "value", kAXNumberOfCharactersAttribute = "character-count"
let kAXSubroleAttribute = "subrole", kAXCloseButtonSubrole = "AXCloseButton"
let kAXChildrenAttribute = "children", kAXButtonRole = "AXButton"
let kAXEnabledAttribute = "enabled", kAXPressAction = "press", kAXFocusedAttribute = "focused"
let kAXPositionAttribute = "position", kAXSizeAttribute = "size"
let kAXDescriptionAttribute = "description", kAXProgressIndicatorRole = "AXProgressIndicator"
let kAXBusyIndicatorRole = "AXBusyIndicator"

enum AXError: Error { case success, attributeUnsupported, noValue, cannotComplete, invalidType }
enum AXValueType { case cgPoint, cgSize }
final class AXValue {
    let point: CGPoint
    let size: CGSize
    init(point: CGPoint = CGPoint(x: 0, y: 0), size: CGSize = CGSize(width: 0, height: 0)) {
        self.point = point; self.size = size
    }
}
func AXValueGetValue(_ value: AXValue, _ type: AXValueType, _ output: UnsafeMutableRawPointer) -> Bool {
    switch type {
    case .cgPoint: output.assumingMemoryBound(to: CGPoint.self).pointee = value.point
    case .cgSize: output.assumingMemoryBound(to: CGSize.self).pointee = value.size
    }
    return true
}

final class AXUIElement {
    let id: String
    var values: [String: AnyObject] = [:]
    var statuses: [String: AXError] = [:]
    init(_ id: String) { self.id = id }
}
struct FakeApplication {
    let processIdentifier: Int32
    func activate() -> Bool { actionLog.append("activate"); return true }
}
let chatInput = AXUIElement("input-A"), chatWindow = AXUIElement("window-A")
let sendButton = AXUIElement("send-A"), messageList = AXUIElement("messages-A")
var currentInput = chatInput, currentWindow = chatWindow, currentPID: Int32 = 123
var duringVerification: (() throws -> Void)?, beforePasteConsumes: (() -> Void)?, afterPaste: (() -> Void)?
var posts: [String] = [], actionLog: [String] = [], pastedURL: URL?
var pendingPaste = false, deliveryMode = "preview"
var visibleMessagesOverride: String?

var searchExpanded = false, searchDuplicate = false, searchMissing = false, searchUnreadable = false, visionMismatch = false, editAfterCapture = false
let searchInput = AXUIElement("search"), contacts = AXUIElement("contacts"), moreContacts = AXUIElement("more")
struct NativeCapture { let draft: String; let title: String; let messages: String }
func nativeWindowImage(_ window: AXUIElement, _ pid: pid_t) throws -> NativeCapture {
    let draft = chatInput.values[kAXValueAttribute] as? String ?? ""
    let preview = pastedURL.map { url in
        descendants(chatInput).contains { string($0, kAXTitleAttribute) == url.lastPathComponent } ||
            (deliveryMode == "unexposed_visible" && chatInput.values[kAXValueAttribute] == nil)
    } ?? false
    let visible = preview ? (deliveryMode == "preview_hidden" ? "" : deliveryMode == "preview_wrong" ? "wrong.pdf" : pastedURL!.lastPathComponent) : draft
    let messages = descendants(messageList).filter { string($0, kAXRoleAttribute) == "AXStaticText" }.map { string($0, kAXTitleAttribute) }.joined(separator: "\n")
    return NativeCapture(draft: visible, title: visionMismatch ? "wrong" : "A",
        messages: visibleMessagesOverride ?? (deliveryMode == "file_visible_twice" && !messages.isEmpty ? messages + "\n" + messages : messages))
}
func recognizedText(_ image: NativeCapture, _ bounds: [String: Double]) throws -> String {
    if bounds["y"] == 1 { return image.title }
    if bounds["y"] == 15 || bounds["y"] == 30 {
        if editAfterCapture { chatInput.values[kAXValueAttribute] = "owner edit during OCR" as NSString }
        return image.messages
    }
    return image.draft
}
func requireNoPermissionDialog() throws {}
func frontmostPID() throws -> pid_t { currentPID }
func front() throws -> FakeApplication { FakeApplication(processIdentifier: currentPID) }
func wechat() throws -> FakeApplication { FakeApplication(processIdentifier: currentPID) }
func axWindows(_ app: FakeApplication) throws -> [AXUIElement] { [currentWindow] }
func CFEqual(_ first: AXUIElement, _ second: AXUIElement) -> Bool { first === second }
func AXUIElementCopyAttributeValue(_ node: AXUIElement, _ key: CFString,
                                   _ output: inout CFTypeRef?) -> AXError {
    let name = key as String
    if let status = node.statuses[name], status != .success { output = nil; return status }
    if let value = node.values[name] { output = value; return .success }
    output = nil
    return .noValue
}
func AXUIElementPerformAction(_ node: AXUIElement, _ action: CFString) -> AXError {
    if node === moreContacts {
        actionLog.append("expand")
        setChildren(contacts, [contactEntry()] + (searchDuplicate ? [contactEntry()] : []))
        return .success
    }
    if node.id == "contact-A" { actionLog.append("select"); return .success }
    guard node === sendButton, action as String == kAXPressAction else { return .invalidType }
    actionLog.append("send")
    posts.append("send:" + string(currentInput, kAXTitleAttribute))
    if ["file_sent", "file_failed", "file_success", "file_old_visible", "file_visible_twice"].contains(deliveryMode) {
        let name = NSPasteboard.general.url!.lastPathComponent
        let sent = row([message(name), label(deliveryMode == "file_failed" ? "发送失败" : deliveryMode == "file_success" ? "发送成功" : "已发送")])
        sent.values[kAXPositionAttribute] = AXValue(point: CGPoint(x: 10, y: 30))
        sent.values[kAXSizeAttribute] = AXValue(size: CGSize(width: 300, height: 10))
        setChildren(messageList, [sent]); setReadableEmpty()
    }
    if ["text_sent", "text_failed"].contains(deliveryMode) {
        let text = currentInput.values[kAXValueAttribute] as? String ?? ""
        let sent = row([message(text), label(deliveryMode == "text_sent" ? "已发送" : "发送失败")])
        sent.values[kAXPositionAttribute] = AXValue(point: CGPoint(x: 10, y: 30))
        sent.values[kAXSizeAttribute] = AXValue(size: CGSize(width: 300, height: 10))
        setChildren(messageList, [sent]); setReadableEmpty()
    }
    return .success
}
func AXUIElementSetAttributeValue(_ node: AXUIElement, _ key: CFString, _ value: CFTypeRef) -> AXError {
    if key as String == kAXFocusedAttribute {
        actionLog.append("focus")
        node.values[key as String] = value
        return .success
    }
    actionLog.append(node === searchInput ? "search" : "write")
    if node === searchInput {
        if value as? String == "" { setChildren(chatWindow, [chatInput, sendButton, messageList, searchInput, titleNode()]) }
        else if !searchMissing {
            setChildren(contacts, searchExpanded ? [moreContacts] : [contactEntry()] + (searchDuplicate ? [contactEntry()] : []))
            setChildren(chatWindow, [chatInput, sendButton, messageList, searchInput, contacts, titleNode()])
        }
    }
    node.values[key as String] = value
    return .success
}

typealias CGWindowID = UInt32
typealias CGKeyCode = UInt16
let kCGWindowLayer = "layer", kCGWindowBounds = "bounds", kCGWindowNumber = "number", kCGWindowName = "name"
// WeChat's on-screen windows, front to back; window 1 is the main window and shows the opened chat.
func wechatWindow(_ id: CGWindowID, _ name: String, _ width: CGFloat, _ height: CGFloat) -> [String: Any] {
    [kCGWindowLayer: 0, kCGWindowNumber: id, kCGWindowName: name, kCGWindowBounds: ["Width": width, "Height": height]]
}
var wechatWindows = [wechatWindow(1, "微信", 800, 600)]
func windows(_ app: FakeApplication) -> [[String: Any]] { wechatWindows }
func recognizedWindowText(_ id: CGWindowID) throws -> [(text: String, box: CGRect)] {
    [(visionMismatch || id != 1 ? "wrong" : string(chatInput, kAXTitleAttribute), CGRect(x: 0.4, y: 0.94, width: 0.2, height: 0.04))]
}
struct CGEventFlags: OptionSet {
    let rawValue: Int
    static let maskCommand = Self(rawValue: 1)
}
var searching = false
final class CGEvent {
    let key: CGKeyCode, down: Bool
    var flags: CGEventFlags = []
    init?(keyboardEventSource: Any?, virtualKey: CGKeyCode, keyDown: Bool) { key = virtualKey; down = keyDown }
    func postToPid(_ pid: pid_t) {
        guard down else { return }
        if key == 3 && flags.contains(.maskCommand) { searching = true; actionLog.append("search") }
        if key == 9 && flags.contains(.maskCommand) && !searching {
            if let url = NSPasteboard.general.url {
                pastedURL = url; actionLog.append("file_paste"); posts.append("paste:" + url.lastPathComponent)
            } else { actionLog.append("write") }
        }
        if key == 36 {
            if searching { searching = false; actionLog.append("select") }
            else { actionLog.append("send"); posts.append("send") }
        }
    }
}
final class NSPasteboardItem {
    var entries: [NSPasteboard.PasteboardType: Data] = [:]
    var types: [NSPasteboard.PasteboardType] { Array(entries.keys) }
    func data(forType type: NSPasteboard.PasteboardType) -> Data? { entries[type] }
    @discardableResult func setData(_ data: Data, forType type: NSPasteboard.PasteboardType) -> Bool { entries[type] = data; return true }
}
final class NSPasteboard {
    struct PasteboardType: Hashable { let rawValue: String; static let string = Self(rawValue: "string") }
    static let general = NSPasteboard()
    var changeCount = 0
    var pasteboardItems: [NSPasteboardItem]? = []
    var url: URL?
    func clearContents() { changeCount += 1; url = nil; pasteboardItems = [] }
    func setString(_ value: String, forType type: PasteboardType) -> Bool {
        let item = NSPasteboardItem(); item.setData(Data(value.utf8), forType: type); pasteboardItems = [item]; return true
    }
    func writeObjects(_ objects: [Any]) -> Bool {
        changeCount += 1
        if let items = objects as? [NSPasteboardItem] { pasteboardItems = items; return true }
        url = objects.first as? URL ?? (objects.first as? NSURL)?.absoluteURL
        return url != nil
    }
}

func process(_ path: String, _ args: [String]) throws {
    if path == "/usr/bin/osascript" {
        actionLog.append("paste_queued")
        pendingPaste = true
        beforePasteConsumes?()
        pastedURL = NSPasteboard.general.url
        if let pastedURL {
            actionLog.append("paste_consumed:" + pastedURL.lastPathComponent)
            posts.append("paste:" + string(currentInput, kAXTitleAttribute))
            switch deliveryMode {
            case "preview", "file_sent", "file_failed", "file_success", "file_old_visible", "file_visible_twice", "preview_hidden", "preview_wrong": setPreview(pastedURL.lastPathComponent)
            case "empty": setReadableEmpty()
            case "unexposed", "unexposed_visible": setUnexposed(.noValue)
            case "unsupported": setUnexposed(.attributeUnsupported)
            case "query_error": setUnexposed(.cannotComplete)
            case "invalid_type": setInvalidInputType()
            case "extra": setPreview(pastedURL.lastPathComponent + " extra")
            case "partial": setPartialPreview(pastedURL.lastPathComponent)
            case "button_named": setButtonNamedPreview(pastedURL.lastPathComponent)
            case "button_extra": setButtonExtraPreview(pastedURL.lastPathComponent)
            case "children_error":
                setUnexposed(.noValue)
                chatInput.statuses[kAXChildrenAttribute] = .cannotComplete
            case "unreadable_child": setUnreadableChild(.attributeUnsupported)
            case "sized", "missized":
                setPreview(pastedURL.lastPathComponent)
                let sized = leaf(pastedURL.lastPathComponent)
                sized.values[kAXValueAttribute] = (deliveryMode == "sized" ? "8 B" : "8.0 KB") as NSString
                setChildren(chatInput, [sized, previewCloseButton()])
            case "hidden_under_close":
                setPreview(pastedURL.lastPathComponent)
                let close = previewCloseButton(), hidden = AXUIElement("hidden-old-attachment")
                hidden.values = [kAXRoleAttribute: "AXImage" as NSString]
                setChildren(close, [hidden])
                setChildren(chatInput, [leaf(pastedURL.lastPathComponent), close])
            case "two_closes":
                setPreview(pastedURL.lastPathComponent)
                setChildren(chatInput, [leaf(pastedURL.lastPathComponent), previewCloseButton(), previewCloseButton()])
            case "extra_empty_leaf":
                setPreview(pastedURL.lastPathComponent)
                setChildren(chatInput, [leaf(pastedURL.lastPathComponent), leaf(""), previewCloseButton()])
            case "direct_send", "direct_send_unexposed":
                let rows = messageList.values[kAXChildrenAttribute] as? [AXUIElement] ?? []
                setChildren(messageList, rows + [message(pastedURL.lastPathComponent)])
            default: break
            }
        }
        afterPaste?()
    } else {
        actionLog.append("click")
        posts.append("click:" + string(currentInput, kAXTitleAttribute))
        try duringVerification?()
    }
}

func setChildren(_ node: AXUIElement, _ children: [AXUIElement]) {
    node.values[kAXChildrenAttribute] = children as NSArray
}
func leaf(_ title: String) -> AXUIElement {
    let node = AXUIElement("preview-\(title)")
    node.values = [kAXRoleAttribute: "AXStaticText" as NSString,
                   kAXTitleAttribute: title as NSString, kAXValueAttribute: title as NSString]
    return node
}
func previewCloseButton() -> AXUIElement {
    let node = AXUIElement("preview-close-button")
    node.values = [kAXRoleAttribute: kAXButtonRole as NSString,
                   kAXSubroleAttribute: kAXCloseButtonSubrole as NSString]
    return node
}
func attachmentButton(_ title: String) -> AXUIElement {
    let node = AXUIElement("attachment-button-\(title)")
    node.values = [kAXRoleAttribute: kAXButtonRole as NSString,
                   kAXTitleAttribute: title as NSString, kAXValueAttribute: title as NSString]
    return node
}
func message(_ title: String) -> AXUIElement {
    let node = AXUIElement("message-\(title)")
    node.values = [kAXRoleAttribute: "AXStaticText" as NSString, kAXTitleAttribute: title as NSString]
    return node
}
func setPreview(_ name: String) {
    chatInput.statuses = [:]
    chatInput.values[kAXValueAttribute] = "\u{FFFC}" as NSString
    setChildren(chatInput, [leaf(name), previewCloseButton()])
}
func setPartialPreview(_ name: String) {
    chatInput.statuses = [:]
    chatInput.values[kAXValueAttribute] = "\u{FFFC}" as NSString
    let unreadable = AXUIElement("unreadable-extra-preview")
    unreadable.values[kAXRoleAttribute] = "AXStaticText" as NSString
    unreadable.statuses[kAXTitleAttribute] = .attributeUnsupported
    unreadable.statuses[kAXValueAttribute] = .attributeUnsupported
    setChildren(chatInput, [leaf(name), unreadable])
}
func setButtonNamedPreview(_ name: String) {
    chatInput.statuses = [:]
    chatInput.values[kAXValueAttribute] = "\u{FFFC}" as NSString
    setChildren(chatInput, [attachmentButton(name), previewCloseButton()])
}
func setButtonExtraPreview(_ name: String) {
    chatInput.statuses = [:]
    chatInput.values[kAXValueAttribute] = "\u{FFFC}" as NSString
    setChildren(chatInput, [leaf(name), attachmentButton("another.pdf"), previewCloseButton()])
}
func setReadableEmpty() {
    chatInput.statuses = [:]
    chatInput.values[kAXValueAttribute] = "" as NSString
    setChildren(chatInput, [])
}
func setUnexposed(_ status: AXError) {
    chatInput.values.removeValue(forKey: kAXValueAttribute)
    chatInput.values[kAXNumberOfCharactersAttribute] = 0 as NSNumber
    chatInput.statuses[kAXValueAttribute] = status
    chatInput.statuses.removeValue(forKey: kAXTitleAttribute)
    chatInput.statuses.removeValue(forKey: kAXChildrenAttribute)
    setChildren(chatInput, [])
}
// The input value is unexposed, yet a child already exists: the draft is not empty.
func setUnreadableChild(_ status: AXError) {
    setUnexposed(status)
    let child = AXUIElement("unreadable-draft-child")
    child.values[kAXRoleAttribute] = "AXImage" as NSString
    child.statuses[kAXTitleAttribute] = .attributeUnsupported
    child.statuses[kAXValueAttribute] = .attributeUnsupported
    setChildren(chatInput, [child])
}
func setInvalidInputType() {
    chatInput.values[kAXValueAttribute] = NSNumber(value: 7)
    chatInput.statuses[kAXValueAttribute] = .success
    setChildren(chatInput, [])
}
func contactEntry() -> AXUIElement { let node = AXUIElement("contact-A"); node.values = [kAXRoleAttribute: "AXButton" as NSString, kAXTitleAttribute: "A" as NSString]; if searchUnreadable { node.statuses[kAXTitleAttribute] = .cannotComplete }; return node }
func titleNode() -> AXUIElement { let node = leaf("A"); node.values[kAXPositionAttribute] = AXValue(point: CGPoint(x: 20, y: 1)); node.values[kAXSizeAttribute] = AXValue(size: CGSize(width: 20, height: 10)); return node }
func installSearch() {
    searchInput.values = [kAXRoleAttribute: kAXTextAreaRole as NSString, kAXTitleAttribute: "搜索" as NSString, kAXValueAttribute: "old" as NSString]
    contacts.values = [kAXRoleAttribute: "AXGroup" as NSString, kAXTitleAttribute: "联系人" as NSString]
    moreContacts.values = [kAXRoleAttribute: "AXButton" as NSString, kAXTitleAttribute: "查看更多" as NSString]
    setChildren(chatWindow, [chatInput, sendButton, messageList, searchInput, contacts, titleNode()])
}
func reset(_ mode: String = "preview") {
    posts = []; actionLog = []; pastedURL = nil; pendingPaste = false; visibleMessagesOverride = nil; searching = false
    searchExpanded = false; searchDuplicate = false; searchMissing = false; searchUnreadable = false; visionMismatch = false; editAfterCapture = false
    currentInput = chatInput; currentWindow = chatWindow; currentPID = 123; wechatWindows = [wechatWindow(1, "微信", 800, 600)]
    duringVerification = nil; beforePasteConsumes = nil; afterPaste = nil; deliveryMode = mode
    chatInput.values = [kAXRoleAttribute: kAXTextAreaRole as NSString,
                        kAXTitleAttribute: "A" as NSString,
                        kAXValueAttribute: "" as NSString,
                        kAXPositionAttribute: AXValue(point: CGPoint(x: 10, y: 20)),
                        kAXSizeAttribute: AXValue(size: CGSize(width: 300, height: 40))]
    chatInput.statuses = [:]; setChildren(chatInput, [])
    chatWindow.values = [kAXRoleAttribute: "AXWindow" as NSString]
    setChildren(chatWindow, [chatInput, sendButton, messageList])
    sendButton.values = [kAXRoleAttribute: kAXButtonRole as NSString,
                         kAXTitleAttribute: "发送" as NSString, kAXEnabledAttribute: true as NSNumber]
    messageList.values = [kAXRoleAttribute: "AXList" as NSString, kAXTitleAttribute: "消息" as NSString, kAXPositionAttribute: AXValue(point: CGPoint(x: 10, y: 15)), kAXSizeAttribute: AXValue(size: CGSize(width: 300, height: 4))]
    setChildren(messageList, [])
    NSPasteboard.general.changeCount = 0; NSPasteboard.general.url = nil
    NSPasteboard.general.pasteboardItems = []
}

extension AttachmentApproval {
    static func create(_ path: String) throws -> Self {
        try reserve(path, (UUID().uuidString + UUID().uuidString).lowercased().filter { $0 != "-" }).materialize(path)
    }
}

func transactionCase(_ path: String, _ identity: AttachmentApproval, _ mode: String,
                     _ beforeConsume: (() -> Void)? = nil,
                     _ after: (() -> Void)? = nil, before: (() -> Void)? = nil) -> [String: Any] {
    reset(mode)
    before?()
    beforePasteConsumes = beforeConsume; afterPaste = after
    let request = SendRequest(target: "A", operation: "message.file",
                              content: .init(text: nil, path: path, file_identity: identity))
    let driver = NativeSend()
    let result = sendTransaction(request, driver)
    return ["result": result, "posts": posts, "actions": actionLog,
            "consumed": pastedURL?.path ?? "", "pending": pendingPaste,
            "draft": string(chatInput, kAXValueAttribute),
            "clipboard_changes": NSPasteboard.general.changeCount]
}

func lifecycleProbe(_ path: String) throws -> [String: Any] {
    reset()
    let approved = URL(fileURLWithPath: path)
    try Data("approved".utf8).write(to: approved)
    let pendingChange = try AttachmentApproval.reserve(path, preparationID(198))
    try Data("changed before send".utf8).write(to: approved)
    let changed = try pendingChange.materialize(path)
    let changedBytes = String(decoding: try Data(contentsOf: URL(fileURLWithPath: changed.snapshot_path)), as: UTF8.self)
    try changed.release()
    try Data("approved".utf8).write(to: approved)
    let identity = try AttachmentApproval.create(path)
    let consumedURL = URL(fileURLWithPath: identity.snapshot_path)
    let unreadable = transactionCase(path, identity, "preview")
    try Data("modified".utf8).write(to: approved, options: .atomic)
    let writeFD = open(consumedURL.path, O_WRONLY | O_TRUNC)
    if writeFD >= 0 { close(writeFD) }
    let replacement = path + ".replacement"
    try Data("wrong-bytes".utf8).write(to: URL(fileURLWithPath: replacement))
    let replaceRefused = rename(replacement, consumedURL.path) != 0
    let unlinkRefused = unlink(consumedURL.path) != 0
    var sealedFile = stat(), sealedFolder = stat()
    _ = lstat(consumedURL.path, &sealedFile)
    _ = lstat(consumedURL.deletingLastPathComponent().path, &sealedFolder)
    let snapshot: [String: Any] = ["bytes": String(decoding: try Data(contentsOf: consumedURL), as: UTF8.self),
                    "uses_source_path": consumedURL.path == path,
                    "sealed": sealedFolder.st_flags & UInt32(UF_IMMUTABLE) != 0,
                    "file_not_immutable": sealedFile.st_flags & UInt32(UF_IMMUTABLE) == 0,
                    "write_refused": writeFD < 0, "replace_refused": replaceRefused,
                    "unlink_refused": unlinkRefused]
    var pending: [AttachmentApproval] = []
    for _ in 0..<31 { pending.append(try AttachmentApproval.create(path)) }
    let quota: String
    do { let unexpected = try AttachmentApproval.create(path); try unexpected.release(); quota = "NO_LIMIT" }
    catch { quota = sendReason(error) }
    for approval in pending { try approval.release() }
    try identity.release() // Synthetic consumer read is now owner-confirmed.
    return ["changed_before_send": changedBytes, "delayed_read": snapshot, "quota": ["reason": quota],
            "released": ["remaining": try FileManager.default.contentsOfDirectory(atPath: AttachmentApproval.root),
                         "source_bytes": String(decoding: try Data(contentsOf: approved), as: UTF8.self)],
            "sent": unreadable["actions"] ?? []]
}

func releaseProbe(_ path: String) throws -> [String: Any] {
    let id = preparationID(197)
    let identity = try AttachmentApproval.reserve(path, id).materialize(path)
    let data = try JSONSerialization.data(withJSONObject: ["path": path, "preparation_id": id])
    let lock = try AttachmentApproval.sendLock()
    var busy = ""
    do { _ = try AttachmentApproval.command(["--release-file"], data, settled: { _, _, _ in }) }
    catch { busy = sendReason(error) }
    let retained = FileManager.default.fileExists(atPath: identity.snapshot_path)
    close(lock)
    let folder = URL(fileURLWithPath: identity.snapshot_path).deletingLastPathComponent().path
    try require(chflags(folder, 0) == 0 && chmod(folder, 0o700) == 0, "FIXTURE_RELEASE_FAILED")
    let released = try AttachmentApproval.command(["--release-file"], data, settled: { _, _, _ in })!
    return ["busy": busy, "retained": retained, "released": released["released"]!,
            "remaining": FileManager.default.fileExists(atPath: folder)]
}

func preparationID(_ index: Int) -> String { String(repeating: String(format: "%02x", index), count: 32) }

func label(_ text: String, _ role: String = "AXStaticText") -> AXUIElement {
    let node = AXUIElement("label-\(role)-\(text)")
    node.values = [kAXRoleAttribute: role as NSString]
    if !text.isEmpty { node.values[kAXTitleAttribute] = text as NSString }
    return node
}
func row(_ parts: [AXUIElement]) -> AXUIElement {
    let node = AXUIElement("row-\(parts.count)")
    node.values = [kAXRoleAttribute: "AXGroup" as NSString]
    setChildren(node, parts)
    return node
}
// WeChat after an explicit Send: the chat shows one more file row (still uploading, or sent) and an empty draft.
func settle(_ name: String, uploading: Bool = false, history: [AXUIElement] = []) {
    let state = uploading ? label("", kAXProgressIndicatorRole) : label("已发送")
    setChildren(messageList, history + [row([message(name), state])])
    setReadableEmpty()
}

func settledRefusal(_ identity: AttachmentApproval, _ chat: String = "A", before: Int = 0) -> String {
    do { try NativeSend.requireSettled(chat, identity.name, before); return "SETTLED" } catch { return sendReason(error) }
}

// The release check fails closed: only exactly one new exact-name row that says it was sent releases.
func settledProbe(_ identity: AttachmentApproval) -> [String: String] {
    let name = identity.name, old = row([message(name), label("已发送")])
    func check(_ before: Int, _ rows: [AXUIElement], _ draft: () -> Void = setReadableEmpty) -> String {
        reset(); setChildren(messageList, rows); draft()
        return settledRefusal(identity, before: before)
    }
    return [
        "substring_old_file": check(0, [row([message("my-" + name), label("已发送")])]),
        "text_mention_only": check(0, [row([message("请看 " + name), label("已发送")])]),
        "unexposed_draft_old_row": check(0, [old], { setUnexposed(.noValue) }),
        "unexposed_draft_new_row": check(1, [old, row([message(name), label("已发送")])], { setUnexposed(.noValue) }),
        "unlabeled_icon": check(0, [row([message(name), label("已发送"), label("", "AXImage")])]),
        "no_sent_state": check(0, [row([message(name)])]),
        "failed_state": check(0, [row([message(name), label("发送失败")])]),
        "old_plus_uploading": check(1, [old, row([message(name), label("", kAXProgressIndicatorRole)])]),
        "old_only": check(1, [old]),
        "old_plus_sent": check(1, [old, row([message(name), label("已发送")])]),
    ]
}

// A full store refuses the next copy and retains its existing copies.
func quotaProbe(_ path: String) throws -> [String: Any] {
    reset()
    let approvedEarly = try AttachmentApproval.reserve(path, preparationID(200))
    var held: [AttachmentApproval] = []
    for _ in 1...32 {
        let identity = try AttachmentApproval.create(path)
        held.append(identity)
    }
    let refusal: String
    do { _ = try AttachmentApproval.reserve(path, preparationID(199)).materialize(path); refusal = "NO_LIMIT" } catch { refusal = sendReason(error) }
    let occupied = try AttachmentApproval.occupied()
    let holders = held.map { URL(fileURLWithPath: $0.snapshot_path).deletingLastPathComponent().lastPathComponent }
    let early: String
    do { _ = try approvedEarly.materialize(path); early = "NO_LIMIT" } catch { early = sendReason(error) }
    let fullCount = try AttachmentApproval.occupied().count
    try held.removeLast().release()
    let replacement = try approvedEarly.materialize(path)
    let replay = try approvedEarly.materialize(path)
    reset()
    setChildren(chatInput, [leaf(held[0].name)])
    let inDraft = settledRefusal(held[0])
    settle(held[0].name)
    let otherChat = settledRefusal(held[0], "B")
    for identity in held + [approvedEarly] { try identity.release() }
    return ["refusal": refusal, "occupied": occupied, "held": holders,
            "approved_before_full": early, "full_count": fullCount,
            "replacement_replayed": replacement.snapshot == replay.snapshot, "in_draft": inDraft, "other_chat": otherChat,
            "remaining": try FileManager.default.contentsOfDirectory(atPath: AttachmentApproval.root).sorted()]
}

// Two native processes compete for the final actual copy, using the production flock and store.
func concurrentQuotaProbe(_ path: String) throws -> [String: Any] {
    let pending = try [AttachmentApproval.reserve(path, preparationID(240)),
                       AttachmentApproval.reserve(path, preparationID(241))]
    var batches: [[String]] = [], counts: [Int] = []
    for full in [true, false] {
        var held: [AttachmentApproval] = []
        if full { for _ in 1...31 { held.append(try AttachmentApproval.create(path)) } }
        let lock = open(AttachmentApproval.root + "/.lock", O_RDWR)
        try require(lock >= 0 && flock(lock, LOCK_EX) == 0, "CONCURRENT_QUOTA_PROBE_FAILED")
        var workers: [(Process, Pipe)] = []
        for identity in pending {
            let process = Process(), output = Pipe()
            process.executableURL = URL(fileURLWithPath: CommandLine.arguments[0])
            process.arguments = ["--materialize", path, String(data: try JSONEncoder().encode(identity), encoding: .utf8)!]
            process.standardOutput = output
            try process.run()
            workers.append((process, output))
        }
        usleep(100_000)
        try require(flock(lock, LOCK_UN) == 0, "CONCURRENT_QUOTA_PROBE_FAILED")
        close(lock)
        var results: [String] = []
        for (process, output) in workers {
            process.waitUntilExit()
            try require(process.terminationStatus == 0, "CONCURRENT_QUOTA_PROBE_FAILED")
            results.append(String(data: output.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8)!
                .trimmingCharacters(in: .whitespacesAndNewlines))
        }
        batches.append(results.sorted())
        counts.append(try AttachmentApproval.occupied().count)
        for identity in held + pending { try identity.release() }
    }
    return ["results": batches[0], "count": counts[0], "room_results": batches[1], "room_count": counts[1]]
}

// Existing unsettled copies expire after 24 hours even while new sends are blocked.
func expiryProbe(_ path: String) throws -> [String: Any] {
    var rows: [[String: Any]] = [], peak = 0
    defer { AttachmentApproval.now = Date.init }
    for index in 1...40 {
        if index == 21 { AttachmentApproval.now = { Date().addingTimeInterval(24 * 3600 + 60) } }
        do { _ = try AttachmentApproval.create(path) }
        catch { rows.append(["index": index, "refused": sendReason(error)]); continue }
        let held = try AttachmentApproval.occupied().count
        peak = max(peak, held)
        rows.append(["index": index, "held": held])
    }
    // Without the clock moving, the copy count cap refuses the 33rd send.
    AttachmentApproval.now = { Date().addingTimeInterval(3 * 24 * 3600) }
    try AttachmentApproval.reserve(path, preparationID(250)).materialize(path).release()
    AttachmentApproval.now = Date.init
    var capped = "NO_LIMIT"
    for index in 1...33 {
        do { _ = try AttachmentApproval.create(path) } catch { capped = "\(index):" + sendReason(error); break }
    }
    AttachmentApproval.now = { Date().addingTimeInterval(3 * 24 * 3600) }
    try AttachmentApproval.reserve(path, preparationID(251)).materialize(path).release()
    AttachmentApproval.now = Date.init
    // The total-size cap refuses as well: two 8-byte copies fill a 20-byte store.
    let saved = AttachmentApproval.limits
    AttachmentApproval.limits.bytes = 20
    let sizedEarly = try AttachmentApproval.reserve(path, preparationID(253))
    var sized = "NO_LIMIT"
    for index in 1...3 {
        do { _ = try AttachmentApproval.create(path) } catch { sized = "\(index):" + sendReason(error); break }
    }
    let delayedSize: String
    do { _ = try sizedEarly.materialize(path); delayedSize = "NO_LIMIT" } catch { delayedSize = sendReason(error) }
    AttachmentApproval.limits = saved
    AttachmentApproval.now = { Date().addingTimeInterval(3 * 24 * 3600) }
    try AttachmentApproval.reserve(path, preparationID(252)).materialize(path).release()
    return ["rows": rows, "peak": peak, "count_cap": capped, "size_cap": sized, "delayed_size_cap": delayedSize,
            "remaining": try FileManager.default.contentsOfDirectory(atPath: AttachmentApproval.root).sorted()]
}

@main enum Probe {
    static func main() throws {
        if CommandLine.arguments[1] == "--materialize" {
            do {
                let identity = try JSONDecoder().decode(AttachmentApproval.self, from: Data(CommandLine.arguments[3].utf8))
                _ = try identity.materialize(CommandLine.arguments[2])
                print("CREATED")
            } catch { print(sendReason(error)) }
            return
        }
        let path = CommandLine.arguments[1]
        try Data("approved".utf8).write(to: URL(fileURLWithPath: path))
        let identity = try AttachmentApproval.create(path)
        let file = transactionCase(path, identity, "preview")
        reset()
        let item = NSPasteboardItem()
        let rich = NSPasteboard.PasteboardType(rawValue: "synthetic.rich")
        item.setData(Data("original".utf8), forType: rich)
        _ = NSPasteboard.general.writeObjects([item])
        chatInput.values[kAXTitleAttribute] = "B" as NSString
        let request = SendRequest(target: "A", operation: "message.text", content: .init(text: "text", path: nil))
        let mismatch = sendTransaction(request, NativeSend())
        let retainedClipboard = NSPasteboard.general.pasteboardItems?.first?.data(forType: rich) == Data("original".utf8)
        let mismatchCase: [String: Any] = ["result": mismatch, "actions": actionLog, "clipboard_restored": retainedClipboard]
        // 11-08: a larger auxiliary window behind the frontmost main window must not be read for the title.
        reset()
        wechatWindows = [wechatWindow(1, "微信", 937, 640), wechatWindow(2, "other", 825, 830)]
        let larger = sendTransaction(request, NativeSend())
        // Another WeChat window in front: refuse before any keystroke.
        reset()
        wechatWindows = [wechatWindow(2, "A", 560, 720), wechatWindow(1, "微信", 937, 640)]
        let other: [String: Any] = ["result": sendTransaction(request, NativeSend()), "actions": actionLog]
        // WeChat 4.0.3.80 AX-first match: ignores noisy OCR ("十"), verifies title via AXTextArea, and focuses before paste.
        reset()
        visionMismatch = true
        chatWindow.values[kAXTitleAttribute] = "微信" as NSString
        chatWindow.values[kAXPositionAttribute] = AXValue(point: CGPoint(x: 111, y: 126))
        chatWindow.values[kAXSizeAttribute] = AXValue(size: CGSize(width: 989, height: 725))
        wechatWindows = [[kCGWindowLayer: 0, kCGWindowNumber: CGWindowID(1), kCGWindowName: "微信",
                          kCGWindowBounds: ["X": CGFloat(111), "Y": CGFloat(126), "Width": CGFloat(989), "Height": CGFloat(725)]]]
        let axSendResult = sendTransaction(request, NativeSend())
        let axMatchedSend: [String: Any] = ["result": axSendResult, "actions": actionLog]
        reset()
        visionMismatch = true
        chatInput.values[kAXTitleAttribute] = "B" as NSString
        chatWindow.values[kAXTitleAttribute] = "微信" as NSString
        chatWindow.values[kAXPositionAttribute] = AXValue(point: CGPoint(x: 111, y: 126))
        chatWindow.values[kAXSizeAttribute] = AXValue(size: CGSize(width: 989, height: 725))
        wechatWindows = [[kCGWindowLayer: 0, kCGWindowNumber: CGWindowID(1), kCGWindowName: "微信",
                          kCGWindowBounds: ["X": CGFloat(111), "Y": CGFloat(126), "Width": CGFloat(989), "Height": CGFloat(725)]]]
        let axMismatchResult = sendTransaction(request, NativeSend())
        let axMatchedMismatch: [String: Any] = ["result": axMismatchResult, "actions": actionLog]
        try identity.release()
        let cases: [String: Any] = ["file": file, "title_mismatch": mismatchCase, "larger_window_behind": larger, "other_window_front": other,
            "ax_matched_send": axMatchedSend, "ax_matched_mismatch": axMatchedMismatch,
            "lifecycle": try lifecycleProbe(path), "release": try releaseProbe(path), "settled": settledProbe(identity),
            "quota": try quotaProbe(path), "concurrent_quota": try concurrentQuotaProbe(path), "expiry": try expiryProbe(path)]
        print(String(data: try JSONSerialization.data(withJSONObject: cases, options: [.sortedKeys]), encoding: .utf8)!)
    }
}
