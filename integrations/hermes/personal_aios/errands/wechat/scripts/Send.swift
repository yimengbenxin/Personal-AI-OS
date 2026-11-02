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
        var before = stat(), after = stat(), named = stat()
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
        try require(fstat(fd, &after) == 0 && lstat(path, &named) == 0 &&
                    before.st_dev == named.st_dev && before.st_ino == named.st_ino &&
                    before.st_size == bytes && before.st_size == after.st_size &&
                    before.st_mtimespec.tv_sec == after.st_mtimespec.tv_sec &&
                    before.st_mtimespec.tv_nsec == after.st_mtimespec.tv_nsec &&
                    before.st_ctimespec.tv_sec == after.st_ctimespec.tv_sec &&
                    before.st_ctimespec.tv_nsec == after.st_ctimespec.tv_nsec, "WECHAT_ATTACHMENT_CHANGED")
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
    return String(describing: error)
}
struct SendSnapshot {
    let title: String
    let draft: String?
    let canSend: Bool
}
protocol ChatIdentity { func verify(_ snapshot: SendSnapshot) throws }
protocol SendDriver {
    func snapshot() throws -> SendSnapshot
    func write(_ text: String) throws
    func pressSend() throws
    func pasteFile(_ path: String, fileIdentity: AttachmentApproval, identity: any ChatIdentity) throws -> String
}
// Identity policy is supplied by the platform. Future K2R evidence replaces this interface.
struct SendRequest: Decodable {
    struct Identity: Decodable, ChatIdentity {
        let display_name: String
        func verify(_ snapshot: SendSnapshot) throws {
            try require(!display_name.isEmpty && display_name != "搜索", "WECHAT_SEND_IDENTITY_INVALID")
            try require(snapshot.title.utf8.elementsEqual(display_name.utf8), "WECHAT_CHAT_TITLE_MISMATCH")
        }
    }
    struct Content: Decodable { let text: String?; let path: String?; var file_identity: AttachmentApproval? = nil }
    let identity: Identity
    let operation: String
    let content: Content
}
func sendTransaction(_ request: SendRequest, _ driver: SendDriver) -> [String: Any] {
    var input = false
    do {
        func checked(_ draft: String) throws -> SendSnapshot {
            let state = try driver.snapshot()
            try request.identity.verify(state)
            try require(state.draft?.utf8.elementsEqual(draft.utf8) == true, "WECHAT_DRAFT_MISMATCH")
            return state
        }
        switch request.operation {
        case "message.text":
            guard let text = request.content.text, !text.isEmpty, request.content.path == nil, request.content.file_identity == nil else {
                throw Failure.message("WECHAT_SEND_CONTENT_INVALID")
            }
            _ = try checked("")
            input = true // AX setters may change a draft even when returning an error.
            try driver.write(text)
            let state = try checked(text)
            try require(state.canSend, "WECHAT_SEND_BUTTON_UNAVAILABLE")
            try driver.pressSend()
        case "message.file":
            guard let path = request.content.path, path.hasPrefix("/"), !path.contains("\0"), request.content.text == nil else {
                throw Failure.message("WECHAT_SEND_CONTENT_INVALID")
            }
            guard let fileIdentity = request.content.file_identity else { throw Failure.message("WECHAT_ATTACHMENT_IDENTITY_REQUIRED") }
            try fileIdentity.verify(path)
            let state = try driver.snapshot()
            try request.identity.verify(state)
            try require(state.draft == nil || state.draft?.isEmpty == true, "WECHAT_DRAFT_MISMATCH")
            input = true // N15: paste can auto-send; every later failure remains unknown.
            let boundary = try driver.pasteFile(path, fileIdentity: fileIdentity, identity: request.identity)
            return ["error": "WECHAT_SEND_OUTCOME_UNKNOWN", "input_posted": true, "detail": boundary]
        default: throw Failure.message("WECHAT_SEND_CONTENT_INVALID")
        }
        return ["error": "WECHAT_SEND_OUTCOME_UNKNOWN", "input_posted": true]
    } catch {
        if let refusal = error as? SendPreInput { return ["not_executed": refusal.reason] }
        return input ? ["error": "WECHAT_SEND_OUTCOME_UNKNOWN", "input_posted": true, "detail": sendReason(error)]
                     : ["not_executed": sendReason(error)]
    }
}
