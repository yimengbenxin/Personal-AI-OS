import Foundation
import CryptoKit
import Darwin

struct AttachmentIdentity: Codable, Equatable {
    let device: Int32
    let inode: String
    let size: Int64
    let sha256: String
    static func capture(_ path: String, copyingTo: FileHandle? = nil) throws -> Self {
        try require(path.hasPrefix("/") && !path.contains("\0"), "WECHAT_SEND_CONTENT_INVALID")
        let fd = open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
        try require(fd >= 0, "WECHAT_ATTACHMENT_UNAVAILABLE")
        defer { close(fd) }
        var before = stat()
        try require(fstat(fd, &before) == 0 && before.st_mode & S_IFMT == S_IFREG, "WECHAT_ATTACHMENT_UNAVAILABLE")
        let limit: Int64 = 25 * 1024 * 1024
        try require(before.st_size <= limit, "WECHAT_ATTACHMENT_TOO_LARGE")
        let stream = FileHandle(fileDescriptor: fd, closeOnDealloc: false)
        var digest = SHA256(), bytes: Int64 = 0
        while let chunk = try stream.read(upToCount: 64 * 1024), !chunk.isEmpty {
            bytes += Int64(chunk.count)
            try require(bytes <= limit, "WECHAT_ATTACHMENT_TOO_LARGE")
            digest.update(data: chunk)
            try copyingTo?.write(contentsOf: chunk)
        }
        return Self(device: before.st_dev, inode: String(before.st_ino), size: bytes,
                    sha256: digest.finalize().map { String(format: "%02x", $0) }.joined())
    }
    func verify(_ path: String) throws {
        try require(try Self.capture(path) == self, "WECHAT_ATTACHMENT_CHANGED")
    }
}

struct SendPreInput: Error { let reason: String }
func sendReason(_ error: Error) -> String {
    if case Failure.message(let message) = error { return message }
    if let refusal = error as? SendPreInput { return refusal.reason }
    return String(describing: error)
}
struct SendSnapshot {
    let title: String
    let draft: String?
    let canSend: Bool
    let chat: [String: Any]  // The on-device observation the title was read from.
}
protocol SendDriver {
    func snapshot() throws -> SendSnapshot
    func prepareWrite(_ query: String) throws
    var sendOutcome: String { get }
    func write(_ text: String) throws
    func pressSend() throws
    func pasteFile(_ path: String, fileIdentity: AttachmentApproval) throws -> String
}
extension SendDriver {
    func prepareWrite(_ query: String) throws {}
    var sendOutcome: String { "unknown" }
}
struct SendRequest: Decodable {
    struct Content: Decodable { let text: String?; let path: String?; var file_identity: AttachmentApproval? = nil; var preparation_id: String? = nil }
    let target: String
    let operation: String
    let content: Content
}
func sendRefusal(_ reason: String) -> [String: Any] {
    var result: [String: Any] = ["not_executed": reason]
    if reason == "WECHAT_CONTACT_AMBIGUOUS" {
        result["next_step"] = "有多个同名联系人，请主人说清楚发给谁。"
    }
    return result
}
func sendTransaction(_ request: SendRequest, _ driver: SendDriver) -> [String: Any] {
    var input = false
    do {
        try driver.prepareWrite(request.target)
        let snapshot = try driver.snapshot()
        guard snapshot.title.utf8.elementsEqual(request.target.utf8) else {  // Nothing typed yet; report what was open (RQ-312).
            var refusal = sendRefusal("WECHAT_CHAT_TITLE_MISMATCH"); refusal["observed_title"] = snapshot.title; return refusal
        }
        var result: [String: Any]
        switch request.operation {
        case "chat.read":  // Read-only: the verified chat's observation, in ax-read's shape; no input, no send key.
            return ["ok": true, "chat_title": snapshot.title, "windows": [snapshot.chat],
                    "content_exposed": snapshot.chat["content_exposed"] as? Bool == true]
        case "message.text":
            guard let text = request.content.text, !text.isEmpty, request.content.path == nil, request.content.file_identity == nil else {
                throw Failure.message("WECHAT_SEND_CONTENT_INVALID")
            }
            input = true
            try driver.write(text)
            try driver.pressSend()
            result = ["outcome": driver.sendOutcome, "input_posted": true]
        case "message.file":
            guard let path = request.content.path, path.hasPrefix("/"), !path.contains("\0"), request.content.text == nil else {
                throw Failure.message("WECHAT_SEND_CONTENT_INVALID")
            }
            guard let fileIdentity = try request.content.file_identity ?? request.content.preparation_id.map({ try AttachmentApproval.reserve(path, $0) }) else {
                throw Failure.message("WECHAT_SEND_CONTENT_INVALID")
            }
            input = true
            let boundary = try driver.pasteFile(path, fileIdentity: fileIdentity)
            result = ["outcome": driver.sendOutcome, "input_posted": true, "detail": boundary]
        default: throw Failure.message("WECHAT_SEND_CONTENT_INVALID")
        }
        if driver.sendOutcome == "unknown" { result["error"] = "WECHAT_SEND_OUTCOME_UNKNOWN" }
        return result
    } catch {
        if let refusal = error as? SendPreInput { return sendRefusal(refusal.reason) }
        return input ? ["outcome": "unknown", "error": "WECHAT_SEND_OUTCOME_UNKNOWN", "input_posted": true, "detail": sendReason(error)]
                     : sendRefusal(sendReason(error))
    }
}
