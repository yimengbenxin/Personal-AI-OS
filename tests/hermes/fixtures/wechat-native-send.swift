import Foundation
import CoreFoundation
import Darwin

extension CGPoint { static var zero: CGPoint { CGPoint(x: 0, y: 0) } }
extension CGSize { static var zero: CGSize { CGSize(width: 0, height: 0) } }

// Fake only the macOS boundaries. The AX traversal/readback helpers are the
// production functions compiled from AX.swift by test_wechat_native_send.py.
let kAXRoleAttribute = "role", kAXTextAreaRole = "AXTextArea"
let kAXTitleAttribute = "title", kAXValueAttribute = "value"
let kAXSubroleAttribute = "subrole", kAXCloseButtonSubrole = "AXCloseButton"
let kAXChildrenAttribute = "children", kAXButtonRole = "AXButton"
let kAXEnabledAttribute = "enabled", kAXPressAction = "press"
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
struct FakeApplication { let processIdentifier: Int32 }
let chatInput = AXUIElement("input-A"), chatWindow = AXUIElement("window-A")
let sendButton = AXUIElement("send-A"), messageList = AXUIElement("messages-A")
var currentInput = chatInput, currentWindow = chatWindow, currentPID: Int32 = 123
var duringVerification: (() throws -> Void)?, beforePasteConsumes: (() -> Void)?, afterPaste: (() -> Void)?
var posts: [String] = [], actionLog: [String] = [], pastedURL: URL?
var pendingPaste = false, deliveryMode = "preview"

func requireNoPermissionDialog() throws {}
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
    guard node === sendButton, action as String == kAXPressAction else { return .invalidType }
    actionLog.append("send")
    posts.append("send:" + string(currentInput, kAXTitleAttribute))
    return .success
}
func AXUIElementSetAttributeValue(_ node: AXUIElement, _ key: CFString, _ value: CFTypeRef) -> AXError {
    node.values[key as String] = value
    return .success
}

final class NSPasteboardItem {
    var types: [String] { [] }
    func data(forType type: String) -> Data? { nil }
    func setData(_ data: Data, forType type: String) {}
}
final class NSPasteboard {
    typealias PasteboardType = String
    static let general = NSPasteboard()
    var changeCount = 0
    var pasteboardItems: [NSPasteboardItem]? = []
    var url: URL?
    func clearContents() { changeCount += 1; url = nil }
    func writeObjects(_ objects: [Any]) -> Bool {
        changeCount += 1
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
            case "preview": setPreview(pastedURL.lastPathComponent)
            case "empty": setReadableEmpty()
            case "unexposed": setUnexposed(.noValue)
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
func reset(_ mode: String = "preview") {
    posts = []; actionLog = []; pastedURL = nil; pendingPaste = false
    currentInput = chatInput; currentWindow = chatWindow; currentPID = 123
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
    messageList.values = [kAXRoleAttribute: "AXList" as NSString, kAXTitleAttribute: "消息" as NSString]
    setChildren(messageList, [])
    NSPasteboard.general.changeCount = 0; NSPasteboard.general.url = nil
    NSPasteboard.general.pasteboardItems = []
}

func checkCase(_ change: @escaping () throws -> Void, _ path: String, _ identity: AttachmentApproval,
               _ mode: String = "preview") -> [String: Any] {
    reset(mode)
    let driver = NativeSend()
    do {
        _ = try driver.snapshot()
        duringVerification = change
        let boundary = try driver.pasteFile(path, fileIdentity: identity,
                                            identity: SendRequest.Identity(display_name: "A"))
        return ["posts": posts, "actions": actionLog, "boundary": boundary,
                "snapshot_path": identity.snapshot_path, "consumed_path": pastedURL?.path ?? ""]
    } catch {
        return ["posts": posts, "actions": actionLog,
                "refused": (error as? SendPreInput)?.reason ?? sendReason(error)]
    }
}

func transactionCase(_ path: String, _ identity: AttachmentApproval, _ mode: String,
                     _ beforeConsume: (() -> Void)? = nil,
                     _ after: (() -> Void)? = nil, before: (() -> Void)? = nil) -> [String: Any] {
    reset(mode)
    before?()
    beforePasteConsumes = beforeConsume; afterPaste = after
    let request = SendRequest(identity: .init(display_name: "A"), operation: "message.file",
                              content: .init(text: nil, path: path, file_identity: identity))
    let driver = NativeSend()
    let result = sendTransaction(request, driver)
    return ["result": result, "posts": posts, "actions": actionLog,
            "consumed": pastedURL?.path ?? "", "pending": pendingPaste, "named_rows_before": driver.namedRowsBefore ?? -1]
}

func lifecycleProbe(_ path: String) throws -> [String: Any] {
    reset()
    let approved = URL(fileURLWithPath: path)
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
    var sealed = stat(); _ = lstat(consumedURL.path, &sealed)
    let snapshot: [String: Any] = ["bytes": String(decoding: try Data(contentsOf: consumedURL), as: UTF8.self),
                    "uses_source_path": consumedURL.path == path,
                    "sealed": sealed.st_flags & UInt32(UF_IMMUTABLE) != 0,
                    "write_refused": writeFD < 0, "replace_refused": replaceRefused,
                    "unlink_refused": unlinkRefused]
    var pending: [AttachmentApproval] = []
    for _ in 0..<31 { pending.append(try AttachmentApproval.create(path)) }
    let quota: String
    do { let unexpected = try AttachmentApproval.create(path); try unexpected.release(); quota = "NO_LIMIT" }
    catch { quota = sendReason(error) }
    for approval in pending { try approval.release() }
    try identity.release() // Synthetic consumer read is now owner-confirmed.
    return ["delayed_read": snapshot, "quota": ["reason": quota],
            "released": ["remaining": try FileManager.default.contentsOfDirectory(atPath: AttachmentApproval.root),
                         "source_bytes": String(decoding: try Data(contentsOf: approved), as: UTF8.self)],
            "sent": unreadable["actions"] ?? []]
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

// Normal sends release their own copy once the chat shows the file settled; no owner card in between.
func cycleProbe(_ path: String) throws -> [[String: Any]] {
    var rows: [[String: Any]] = []
    for index in 1...12 {
        reset()
        let identity = try AttachmentApproval.reserve(path, preparationID(index))
        let row = transactionCase(path, identity, "preview")
        settle(identity.name, uploading: true)
        let uploading = settledRefusal(identity)
        settle(identity.name)
        try NativeSend.requireSettled("A", identity.name, row["named_rows_before"] as? Int ?? -1)
        try identity.release()
        let result = row["result"] as? [String: Any] ?? [:]
        let remaining = try FileManager.default.contentsOfDirectory(atPath: AttachmentApproval.root).sorted()
        rows.append(["index": index, "result": result, "actions": row["actions"] ?? [], "uploading": uploading,
                     "remaining": remaining, "name": identity.name])
    }
    return rows
}

// Without a settled release, the ninth preparation refuses before approval and names the eight holders.
func quotaProbe(_ path: String) throws -> [String: Any] {
    reset()
    let approvedEarly = try AttachmentApproval.reserve(path, preparationID(200))
    var held: [AttachmentApproval] = []
    for index in 1...32 {
        let identity = try AttachmentApproval.reserve(path, preparationID(100 + index))
        _ = transactionCase(path, identity, "preview")
        held.append(identity)
    }
    let refusal: String
    do { _ = try AttachmentApproval.reserve(path, preparationID(199)); refusal = "NO_LIMIT" } catch { refusal = sendReason(error) }
    let occupied = try AttachmentApproval.occupied()
    let early = transactionCase(path, approvedEarly, "preview")
    reset()
    setChildren(chatInput, [leaf(held[0].name)])
    let inDraft = settledRefusal(held[0])
    settle(held[0].name)
    let otherChat = settledRefusal(held[0], "B")
    for identity in held + [approvedEarly] { try identity.release() }
    return ["refusal": refusal, "occupied": occupied, "held": held.map { URL(fileURLWithPath: $0.snapshot_path).deletingLastPathComponent().lastPathComponent },
            "approved_before_full": early["result"] ?? [:], "in_draft": inDraft, "other_chat": otherChat,
            "remaining": try FileManager.default.contentsOfDirectory(atPath: AttachmentApproval.root).sorted()]
}

// The N15-floor shape never verifies a settled message, so only the 24-hour release frees its copies.
func floorProbe(_ path: String) throws -> [String: Any] {
    var rows: [[String: Any]] = [], peak = 0
    defer { AttachmentApproval.now = Date.init }
    for index in 1...40 {
        if index == 21 { AttachmentApproval.now = { Date().addingTimeInterval(24 * 3600 + 60) } }
        let identity: AttachmentApproval
        do { identity = try AttachmentApproval.reserve(path, preparationID(index)) }
        catch { rows.append(["index": index, "refused": sendReason(error)]); continue }
        let row = transactionCase(path, identity, "unexposed")
        let held = try AttachmentApproval.occupied().count
        peak = max(peak, held)
        rows.append(["index": index, "detail": (row["result"] as? [String: Any])?["detail"] ?? "", "held": held])
    }
    // Without the clock moving, the copy count cap refuses the 33rd preparation before approval.
    AttachmentApproval.now = { Date().addingTimeInterval(3 * 24 * 3600) }
    _ = try AttachmentApproval.reserve(path, preparationID(250))
    AttachmentApproval.now = Date.init
    var capped = "NO_LIMIT"
    for index in 1...33 {
        do { _ = try AttachmentApproval.create(path) } catch { capped = "\(index):" + sendReason(error); break }
    }
    AttachmentApproval.now = { Date().addingTimeInterval(3 * 24 * 3600) }
    _ = try AttachmentApproval.reserve(path, preparationID(251))
    AttachmentApproval.now = Date.init
    // The total-size cap refuses as well: two 8-byte copies fill a 20-byte store.
    let saved = AttachmentApproval.limits
    AttachmentApproval.limits.bytes = 20
    var sized = "NO_LIMIT"
    for index in 1...3 {
        do { _ = try AttachmentApproval.create(path) } catch { sized = "\(index):" + sendReason(error); break }
    }
    AttachmentApproval.limits = saved
    AttachmentApproval.now = { Date().addingTimeInterval(3 * 24 * 3600) }
    _ = try AttachmentApproval.reserve(path, preparationID(252))
    return ["rows": rows, "peak": peak, "count_cap": capped, "size_cap": sized,
            "remaining": try FileManager.default.contentsOfDirectory(atPath: AttachmentApproval.root).sorted()]
}

@main enum Probe {
    static func main() throws {
        let path = CommandLine.arguments[1]
        try Data("approved".utf8).write(to: URL(fileURLWithPath: path))
        let identity = try AttachmentApproval.create(path)
        var cases: [String: Any] = [
            "title_during_hash": checkCase({ chatInput.values[kAXTitleAttribute] = "B" as NSString }, path, identity),
            "window_during_hash": checkCase({ currentWindow = AXUIElement("window-B") }, path, identity),
            "input_during_hash": checkCase({
                let other = AXUIElement("input-B"); other.values = chatInput.values
                setChildren(chatWindow, [other, sendButton, messageList]); currentInput = other
            }, path, identity),
            "clipboard_during_hash": checkCase({ NSPasteboard.general.clearContents() }, path, identity),
            "same_target": checkCase({}, path, identity),
            "chat_after_paste": transactionCase(path, identity, "preview", nil, {
                chatInput.values[kAXTitleAttribute] = "B" as NSString
            }),
            "clipboard_before_consume": transactionCase(path, identity, "preview", {
                _ = NSPasteboard.general.writeObjects([URL(fileURLWithPath: path + ".unapproved")])
            }),
            "unreadable_after_paste": transactionCase(path, identity, "unexposed"),
            "unsupported_after_paste": transactionCase(path, identity, "unsupported"),
            "query_error_after_paste": transactionCase(path, identity, "query_error"),
            "invalid_type_after_paste": transactionCase(path, identity, "invalid_type"),
            "empty_after_paste": transactionCase(path, identity, "empty"),
            "extra_after_paste": transactionCase(path, identity, "extra"),
            "button_named_after_paste": transactionCase(path, identity, "button_named"),
            "button_extra_after_paste": transactionCase(path, identity, "button_extra"),
            "partial_after_paste": transactionCase(path, identity, "partial"),
            "children_error_after_paste": transactionCase(path, identity, "children_error"),
            "direct_send_after_paste": transactionCase(path, identity, "direct_send"),
            "unreadable_child_before_paste": transactionCase(path, identity, "preview", before: {
                setUnreadableChild(.attributeUnsupported)
            }),
            "readable_child_before_paste": transactionCase(path, identity, "preview", before: {
                chatInput.values[kAXValueAttribute] = "" as NSString
                setChildren(chatInput, [leaf("older-draft.pdf"), previewCloseButton()])
            }),
            "unreadable_child_after_paste": transactionCase(path, identity, "unreadable_child"),
            "extra_empty_leaf_after_paste": transactionCase(path, identity, "extra_empty_leaf"),
            "close_only_before_paste": transactionCase(path, identity, "preview", before: {
                setChildren(chatInput, [previewCloseButton()])
            }),
            "hidden_under_close_after_paste": transactionCase(path, identity, "hidden_under_close"),
            "two_closes_after_paste": transactionCase(path, identity, "two_closes"),
            "direct_send_with_history": transactionCase(path, identity, "direct_send", before: {
                setChildren(messageList, [message(URL(fileURLWithPath: identity.snapshot_path).lastPathComponent)])
            }),
            "direct_send_with_history_unexposed": transactionCase(path, identity, "direct_send_unexposed", before: {
                setChildren(messageList, [message(URL(fileURLWithPath: identity.snapshot_path).lastPathComponent)])
                setUnexposed(.noValue)
            }),
            "sized_after_paste": transactionCase(path, identity, "sized"),
            "missized_after_paste": transactionCase(path, identity, "missized")
        ]
        try identity.release()
        cases["lifecycle"] = try lifecycleProbe(path)
        cases["cycles"] = try cycleProbe(path)
        cases["quota"] = try quotaProbe(path)
        cases["settled"] = settledProbe(identity)
        cases["floor"] = try floorProbe(path)
        let data = try JSONSerialization.data(withJSONObject: cases, options: [.sortedKeys])
        print(String(data: data, encoding: .utf8)!)
    }
}
