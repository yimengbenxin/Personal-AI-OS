import AppKit
import ApplicationServices
import Darwin

final class NativeSend: SendDriver {
    // Drives WeChat's keyboard send path (search, Return, paste, Return) and reads the opened chat's title on-device
    // (exact AX window first on WeChat 4.0.x, Vision OCR fallback on 4.1.15+), focusing the verified AXTextArea before paste.
    func snapshot() throws -> SendSnapshot {
        try requireNoPermissionDialog()
        let window = try frontWindow()
        let chat = try chatObservation(window)
        guard let title = (chat["chat_titles"] as? [String])?.first else { throw Failure.message("WECHAT_CHAT_TITLE_UNREADABLE") }
        let input = matchedAXWindow(window).flatMap(chatTextArea(in:))
        verifiedInput = input.flatMap { string($0, kAXTitleAttribute) == title ? $0 : nil }
        return SendSnapshot(title: title, draft: nil, canSend: false, chat: chat)
    }
    var sendOutcome = "unknown"
    private var verifiedInput: AXUIElement?
    private var savedClipboard: [[NSPasteboard.PasteboardType: Data]]?
    private func focusVerifiedInput() {
        guard let input = verifiedInput else { return }
        _ = AXUIElementSetAttributeValue(input, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        usleep(100_000)
    }
    deinit { restoreClipboard() }  // Also after a refusal (for example a title mismatch).
    private func bringForward() throws {
        let app = try wechat()
        _ = app.activate()
        var deadline = Date().addingTimeInterval(1)
        while try frontmostPID() != app.processIdentifier && Date() < deadline { usleep(50_000) }
        if try frontmostPID() != app.processIdentifier {
            try process("/usr/bin/open", ["-b", "com.tencent.xinWeChat"])
            deadline = Date().addingTimeInterval(2)
            while try frontmostPID() != app.processIdentifier && Date() < deadline { usleep(50_000) }
        }
        _ = try front()
    }
    private func keystroke(_ key: CGKeyCode, command: Bool = false) throws {
        let pid = try wechat().processIdentifier
        for down in [true, false] {
            let event = CGEvent(keyboardEventSource: nil, virtualKey: key, keyDown: down)
            if command { event?.flags = .maskCommand }
            event?.postToPid(pid)
        }
        usleep(150_000)
    }
    private func pasteText(_ text: String) throws {
        let board = NSPasteboard.general
        if savedClipboard == nil {
            savedClipboard = board.pasteboardItems?.map { item in
                Dictionary(uniqueKeysWithValues: item.types.compactMap { type in item.data(forType: type).map { (type, $0) } })
            } ?? []
        }
        board.clearContents()
        try require(board.setString(text, forType: .string), "WECHAT_CLIPBOARD_WRITE_FAILED")
        try keystroke(9, command: true)
        usleep(500_000)  // WeChat reads the pasteboard asynchronously.
    }
    private func restoreClipboard() {
        guard let saved = savedClipboard else { return }
        let items = saved.map { pairs -> NSPasteboardItem in
            let item = NSPasteboardItem()
            for (type, data) in pairs { item.setData(data, forType: type) }
            return item
        }
        NSPasteboard.general.clearContents()
        if !items.isEmpty { NSPasteboard.general.writeObjects(items) }
        savedClipboard = nil
    }
    // WeChat's frontmost on-screen window, the one that receives the posted keystrokes (window lists run front to back).
    private func frontWindow() throws -> [String: Any] {
        guard let window = windows(try wechat()).first(where: { ($0[kCGWindowLayer as String] as? Int) == 0 }) else {
            throw Failure.message("WECHAT_WINDOW_NOT_VISIBLE")
        }
        return window
    }
    func prepareWrite(_ query: String) throws {
        try bringForward()
        // Search only in the main window (titled 微信): in any other window the name and Return could reach another chat.
        try require(try frontWindow()[kCGWindowName as String] as? String == "微信", "WECHAT_MAIN_WINDOW_NOT_FRONT")
        try keystroke(3, command: true)  // Cmd+F focuses WeChat's search.
        usleep(500_000)
        try pasteText(query)
        usleep(1_000_000)                // Let the results settle, then open the top one.
        try keystroke(36)
        usleep(1_200_000)
    }
    func write(_ text: String) throws {
        _ = try front()
        focusVerifiedInput()
        try pasteText(text)
    }
    func pressSend() throws {
        _ = try front()
        try keystroke(36)
        sendOutcome = "sent"
        usleep(300_000)
        restoreClipboard()
    }
    // Passive, fail-closed read before releasing a copy: the approved chat's draft is visibly empty, exactly one
    // new row carries this exact name, and that row says it was sent. Anything else keeps the copy.
    static func requireSettled(_ chat: String, _ name: String, _ rowsBefore: Int) throws {
        let isChat = { (node: AXUIElement) in string(node, kAXRoleAttribute) == kAXTextAreaRole && string(node, kAXTitleAttribute) == chat }
        let windows = try axWindows(try wechat()).filter { descendants($0).contains(where: isChat) }
        let inputs = windows.flatMap { descendants($0).filter(isChat) }
        try require(windows.count == 1 && inputs.count == 1, "WECHAT_ATTACHMENT_CHAT_NOT_VISIBLE")
        // An unexposed input (the N15 floor shape) cannot show that the file left the draft.
        var children: CFTypeRef?
        let status = AXUIElementCopyAttributeValue(inputs[0], kAXChildrenAttribute as CFString, &children)
        try require(try readableText(inputs[0], kAXValueAttribute) == "" && status == .success &&
                    (children as? [AXUIElement])?.isEmpty == true,
                    "WECHAT_ATTACHMENT_STILL_IN_DRAFT")
        let rows = namedRows(windows[0], name)
        try require(rows.count == rowsBefore + 1, "WECHAT_ATTACHMENT_NOT_SETTLED")
        let leaves = descendants(rows[rows.count - 1]).filter { (attr($0, kAXChildrenAttribute) as? [AXUIElement] ?? []).isEmpty }
        let labels = leaves.map { node in
            [kAXTitleAttribute, kAXValueAttribute, kAXDescriptionAttribute].map { string(node, $0) }.filter { !$0.isEmpty }
        }
        let busy = ["发送中", "上传中", "正在发送", "发送失败", "重新发送", "重发", "失败"]
        try require(labels.allSatisfy { !$0.isEmpty } && labels.joined().contains { ["已发送", "发送成功", "已送达"].contains($0) } &&
                    !labels.joined().contains { text in busy.contains { text.contains($0) } } &&
                    !leaves.contains { [kAXProgressIndicatorRole, kAXBusyIndicatorRole].contains(string($0, kAXRoleAttribute)) },
                    "WECHAT_ATTACHMENT_NOT_SETTLED")
    }
    // Message rows that carry exactly this file name: their growth, not a title set, shows a new message.
    static func namedRows(_ window: AXUIElement, _ name: String) -> [AXUIElement] {
        descendants(window).filter { string($0, kAXRoleAttribute) == "AXList" && string($0, kAXTitleAttribute) == "消息" }
            .flatMap { attr($0, kAXChildrenAttribute) as? [AXUIElement] ?? [] }
            .filter { descendants($0).contains { node in
                [kAXTitleAttribute, kAXValueAttribute, kAXDescriptionAttribute].contains { string(node, $0) == name } } }
    }
    func pasteFile(_ path: String, fileIdentity approval: AttachmentApproval) throws -> String {
        let board = NSPasteboard.general
        var posted = false
        do {
            let fileIdentity = try approval.materialize(path)
            _ = try front()
            focusVerifiedInput()
            board.clearContents()
            try require(board.writeObjects([URL(fileURLWithPath: fileIdentity.snapshot_path) as NSURL]), "WECHAT_CLIPBOARD_WRITE_FAILED")
            posted = true
            try keystroke(9, command: true)
            usleep(500_000)  // WeChat reads the file URL asynchronously.
            try pressSend()
            return "attachment_input_posted"
        } catch {
            if !posted { throw SendPreInput(reason: sendReason(error)) }
            throw error // Never clear a draft after losing the verified chat/content boundary.
        }
    }
}
@main enum SendAX {
    static func main() {
        do {
            let data = FileHandle.standardInput.readDataToEndOfFile()
            // Preparation and release belong to the attachment lifecycle; only the settled check reads WeChat.
            if let reply = try AttachmentApproval.command(Array(CommandLine.arguments.dropFirst()), data,
                                                          settled: NativeSend.requireSettled) {
                emit(reply)
                return
            }
            let object = try JSONSerialization.jsonObject(with: data) as? [String: Any]
            try require(CommandLine.arguments.count == 1, "ax-send reads trusted JSON from stdin")
            try require(Set(object?.keys.map { $0 } ?? []) == ["target", "operation", "content"], "WECHAT_SEND_CONTENT_INVALID")
            let content = object?["content"] as? [String: Any]
            let fields = Set(content?.keys.map { $0 } ?? [])
            let operation = object?["operation"] as? String
            try require(operation == "message.file" ? fields == ["path", "preparation_id"] || fields == ["path", "file_identity"]
                        : fields == (operation == "chat.read" ? [] : ["text"]), "WECHAT_SEND_CONTENT_INVALID")
            let request = try JSONDecoder().decode(SendRequest.self, from: data)
            let lock = try AttachmentApproval.sendLock()
            defer { close(lock) }
            let driver = NativeSend()
            emit(sendTransaction(request, driver))
        } catch { emit(sendRefusal(sendReason(error))) }
    }
}
