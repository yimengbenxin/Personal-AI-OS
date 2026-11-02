import AppKit
import ApplicationServices
import Darwin

final class NativeSend: SendDriver {
    var namedRowsBefore: Int?
    var input: AXUIElement?
    var window: AXUIElement?
    var approvedPID: pid_t?
    var approvedTitle = ""
    var approvedText = ""
    func snapshot() throws -> SendSnapshot {
        try requireNoPermissionDialog()
        let app = try front()
        if let approvedPID { try require(approvedPID == app.processIdentifier, "WECHAT_PROCESS_CHANGED") }
        let windows = try axWindows(app)
        let matches = windows.flatMap { window in descendants(window).filter {
            string($0, kAXRoleAttribute) == kAXTextAreaRole && !string($0, kAXTitleAttribute).isEmpty && string($0, kAXTitleAttribute) != "搜索"
        }.map { (window, $0) } }
        try require(matches.count == 1, "WECHAT_CHAT_INPUT_NOT_UNIQUE")
        let (currentWindow, currentInput) = matches[0]
        if let window { try require(CFEqual(window, currentWindow), "WECHAT_CHAT_WINDOW_CHANGED") }
        if let input { try require(CFEqual(input, currentInput), "WECHAT_CHAT_INPUT_CHANGED") }
        else { approvedTitle = string(currentInput, kAXTitleAttribute) }
        input = currentInput; window = currentWindow; approvedPID = app.processIdentifier
        return SendSnapshot(title: string(currentInput, kAXTitleAttribute), draft: try readableText(currentInput, kAXValueAttribute), canSend: sendButtons().count == 1)
    }
    func sendButtons() -> [AXUIElement] {
        guard let window else { return [] }
        return descendants(window).filter {
            string($0, kAXRoleAttribute) == kAXButtonRole && string($0, kAXTitleAttribute) == "发送" && attr($0, kAXEnabledAttribute) as? Bool == true
        }
    }
    func write(_ text: String) throws {
        let state = try snapshot()
        try require(state.title.utf8.elementsEqual(approvedTitle.utf8) && state.draft?.isEmpty == true, "WECHAT_CHAT_CHANGED_BEFORE_INPUT")
        guard let input else { throw Failure.message("WECHAT_CHAT_INPUT_MISSING") }
        approvedText = text
        try require(AXUIElementSetAttributeValue(input, kAXValueAttribute as CFString, text as CFString) == .success,
                    "WECHAT_DRAFT_WRITE_FAILED")
        try require((attr(input, kAXValueAttribute) as? String)?.utf8.elementsEqual(text.utf8) == true, "WECHAT_DRAFT_READBACK_FAILED")
    }
    func pressSend() throws {
        let state = try snapshot()
        try require(state.title.utf8.elementsEqual(approvedTitle.utf8) && state.draft?.utf8.elementsEqual(approvedText.utf8) == true, "WECHAT_CHAT_CHANGED_BEFORE_SEND")
        let buttons = sendButtons()
        try require(buttons.count == 1, "WECHAT_SEND_BUTTON_UNAVAILABLE")
        try require(AXUIElementPerformAction(buttons[0], kAXPressAction as CFString) == .success, "WECHAT_SEND_ACTION_UNKNOWN")
    }
    // Passive, fail-closed read before releasing a copy: the approved chat's draft is visibly empty, exactly one
    // new row carries this exact name, and that row says it was sent. Anything else keeps the copy.
    static func requireSettled(_ chat: String, _ name: String, _ rowsBefore: Int) throws {
        let isChat = { (node: AXUIElement) in string(node, kAXRoleAttribute) == kAXTextAreaRole && string(node, kAXTitleAttribute) == chat }
        let windows = try axWindows(try wechat()).filter { descendants($0).contains(where: isChat) }
        let inputs = windows.flatMap { descendants($0).filter(isChat) }
        try require(windows.count == 1 && inputs.count == 1, "WECHAT_ATTACHMENT_CHAT_NOT_VISIBLE")
        // An unexposed input (the N15 floor shape) cannot show that the file left the draft.
        try require(try readableText(inputs[0], kAXValueAttribute) == "" && readableChildren(inputs[0]).isEmpty,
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
    // Count every node under the input, close buttons and their subtrees included; any AX query failure throws.
    func draftTree() throws -> (nodes: Int, closes: Int, leaves: [AXUIElement]) {
        guard let input else { throw Failure.message("WECHAT_CHAT_INPUT_MISSING") }
        var nodes = [input], leaves: [AXUIElement] = [], closes = 0, index = 0
        while index < nodes.count {
            let children = try readableChildren(nodes[index])
            let close = string(nodes[index], kAXRoleAttribute) == kAXButtonRole && string(nodes[index], kAXSubroleAttribute) == kAXCloseButtonSubrole
            if index > 0 && close { closes += 1 } else if index > 0 && children.isEmpty { leaves.append(nodes[index]) }
            nodes += children
            index += 1
        }
        return (nodes.count - 1, closes, leaves)
    }
    // nil is the N15 floor: no readable value and nothing under the input. Any node, even a close button, is evidence.
    func attachmentPreview(_ state: SendSnapshot, _ name: String, _ size: Int64) throws -> Bool? {
        let tree = try draftTree()
        if tree.nodes == 0 {
            guard let draft = state.draft else { return nil }
            return draft == name
        }
        let labels = try tree.leaves.flatMap { node -> [String] in
            let title = try readableText(node, kAXTitleAttribute), value = try readableText(node, kAXValueAttribute)
            try require(title != nil || value != nil, "WECHAT_ATTACHMENT_PREVIEW_UNREADABLE")
            return Array(Set([title, value].compactMap { $0 }.filter { !$0.isEmpty }))
        }
        try require(tree.closes <= 1, "WECHAT_ATTACHMENT_PREVIEW_MISMATCH")
        if labels.isEmpty { return false }
        try require(tree.leaves.count == 1 && labels.contains(name) && labels.allSatisfy { $0 == name || sized($0, size) } &&
                    [nil, "", "\u{FFFC}", name].contains(state.draft), "WECHAT_ATTACHMENT_PREVIEW_MISMATCH")
        return true
    }
    // A displayed size such as "8 B" or "1.2 MB" must round from the approved bytes (1000 or 1024 units).
    func sized(_ label: String, _ bytes: Int64) -> Bool {
        let parts = label.uppercased().split(separator: " ", omittingEmptySubsequences: true)
        let units = ["B": 0.0, "KB": 1, "K": 1, "MB": 2, "M": 2, "GB": 3, "G": 3]
        guard parts.count == 2, let number = Double(parts[0]), let power = units[String(parts[1])] else { return false }
        let step = pow(10, -Double(parts[0].split(separator: ".").dropFirst().first?.count ?? 0))
        return [1000.0, 1024].contains { abs(Double(bytes) / pow($0, power) - number) < step }
    }
    func pasteFile(_ path: String, fileIdentity approval: AttachmentApproval, identity: any ChatIdentity) throws -> String {
        let board = NSPasteboard.general, version = NSPasteboard.general.changeCount
        var posted = false, owned: Int?
        let saved = board.pasteboardItems?.map { old -> NSPasteboardItem in
            let copy = NSPasteboardItem()
            for type in old.types { if let data = old.data(forType: type) { _ = copy.setData(data, forType: type) } }
            return copy
        } ?? []
        defer { if !posted && owned == board.changeCount { board.clearContents(); if !saved.isEmpty { _ = board.writeObjects(saved) } } }
        do {
            let fileIdentity = try approval.materialize(path)
            try fileIdentity.verify(path)
            func beforePaste() throws {
                let state = try snapshot()
                try identity.verify(state)
                try require(try draftTree().nodes == 0 && state.draft?.isEmpty != false, "WECHAT_DRAFT_NOT_EMPTY")
            }
            try beforePaste()
            guard let input else { throw Failure.message("WECHAT_CHAT_INPUT_MISSING") }
            let bounds = frame(input)
            guard let x = bounds["x"], let y = bounds["y"], let width = bounds["width"], let height = bounds["height"] else {
                throw Failure.message("WECHAT_CHAT_INPUT_BOUNDS_UNAVAILABLE")
            }
            try require(width > 0 && height > 0, "WECHAT_CHAT_INPUT_BOUNDS_UNAVAILABLE")
            try require(board.changeCount == version, "WECHAT_CLIPBOARD_CHANGED_BEFORE_PASTE")
            let click = URL(fileURLWithPath: CommandLine.arguments[0]).deletingLastPathComponent().appendingPathComponent("click").path
            try process(click, [String(x + width / 2), String(y + height / 2)])
            try beforePaste()
            try require(board.changeCount == version, "WECHAT_CLIPBOARD_CHANGED_BEFORE_PASTE")
            board.clearContents()
            owned = board.changeCount
            try require(board.writeObjects([URL(fileURLWithPath: fileIdentity.snapshot_path) as NSURL]), "WECHAT_CLIPBOARD_WRITE_FAILED")
            owned = board.changeCount
            let name = URL(fileURLWithPath: fileIdentity.snapshot_path).lastPathComponent
            guard let window else { throw Failure.message("WECHAT_CHAT_WINDOW_CHANGED") }
            let rowsBefore = Self.namedRows(window, name).count
            namedRowsBefore = rowsBefore
            let size = fileIdentity.source.size
            try beforePaste()
            try require(board.changeCount == owned, "WECHAT_CLIPBOARD_CHANGED_BEFORE_PASTE")
            posted = true // System Events can queue input even if its subprocess later fails.
            try process("/usr/bin/osascript", ["-e", "tell application \"System Events\" to keystroke \"v\" using command down"])
            for attempt in 0..<20 {
                let state = try snapshot()
                try identity.verify(state)
                try require(board.changeCount == owned, "WECHAT_CLIPBOARD_CHANGED_AFTER_PASTE")
                if Self.namedRows(window, name).count > rowsBefore { return "possible_direct_paste_send" }
                let preview = try attachmentPreview(state, name, size)
                if preview == true || preview == nil {
                    // Re-read at the action boundary; AXPress targets this bound window's button, not global Return.
                    let final = try snapshot()
                    try identity.verify(final)
                    try require(try attachmentPreview(final, name, size) == preview && board.changeCount == owned, "WECHAT_ATTACHMENT_PREVIEW_CHANGED")
                    let buttons = sendButtons()
                    try require(buttons.count == 1, "WECHAT_SEND_BUTTON_UNAVAILABLE")
                    try require(AXUIElementPerformAction(buttons[0], kAXPressAction as CFString) == .success, "WECHAT_SEND_ACTION_UNKNOWN")
                    return preview == true ? "verified_attachment_preview" : "input_unexposed_n15_floor"
                }
                try require(state.draft?.isEmpty == true, "WECHAT_ATTACHMENT_PREVIEW_MISMATCH")
                if attempt < 19 { Thread.sleep(forTimeInterval: 0.05) }
            }
            return "paste_consumption_unverified"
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
            try require(Set(object?.keys.map { $0 } ?? []) == ["identity", "operation", "content"], "WECHAT_SEND_CONTENT_INVALID")
            let content = object?["content"] as? [String: Any]
            let fields: Set<String> = object?["operation"] as? String == "message.file" ? ["path", "file_identity"] : ["text"]
            try require(Set(content?.keys.map { $0 } ?? []) == fields, "WECHAT_SEND_CONTENT_INVALID")
            let request = try JSONDecoder().decode(SendRequest.self, from: data)
            let lock = try AttachmentApproval.sendLock()
            defer { close(lock) }
            let driver = NativeSend()
            var reply = sendTransaction(request, driver)
            // The settled release compares against this count; the floor shape never releases on its own.
            if let rows = driver.namedRowsBefore, reply["detail"] as? String != "input_unexposed_n15_floor" { reply["named_rows_before"] = rows }
            emit(reply)
        } catch { emit(["not_executed": sendReason(error)]) }
    }
}
