import Foundation
import Darwin

// Approval owns bytes for WeChat's asynchronous read, independently of the source path.
struct AttachmentApproval: Codable {
    let source: AttachmentIdentity
    let snapshot: AttachmentIdentity?
    let snapshot_path: String
    static var root: String {
        FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/PersonalAIOS/wechat/attachments").path
    }
    private static func checkRoot() throws {
        var info = stat()
        try require(lstat(root, &info) == 0 && info.st_mode & S_IFMT == S_IFDIR &&
                    info.st_uid == geteuid() && info.st_mode & 0o777 == 0o700, "WECHAT_ATTACHMENT_STORE_UNAVAILABLE")
    }
    private static func locked<T>(_ body: () throws -> T) throws -> T {
        try FileManager.default.createDirectory(atPath: root, withIntermediateDirectories: true,
                                               attributes: [.posixPermissions: 0o700])
        try checkRoot()
        let fd = open(root + "/.lock", O_CREAT | O_RDWR | O_NOFOLLOW, 0o600)
        try require(fd >= 0, "WECHAT_ATTACHMENT_STORE_UNAVAILABLE")
        defer { close(fd) }
        try require(flock(fd, LOCK_EX | LOCK_NB) == 0, "WECHAT_ATTACHMENT_STORE_BUSY")
        return try body()
    }
    // Folders are named by the platform's preparation id, so the store itself lists who holds each copy.
    static func owner(_ id: String) -> Bool { id.count == 64 && id.allSatisfy { "0123456789abcdef".contains($0) } }
    static func occupied() throws -> [String] {
        var info = stat()
        if lstat(root, &info) != 0 { try require(errno == ENOENT, "WECHAT_ATTACHMENT_STORE_UNAVAILABLE"); return [] }
        try checkRoot()
        return try FileManager.default.contentsOfDirectory(atPath: root).filter { $0 != ".lock" }.sorted()
    }
    static var limits = (copies: 32, bytes: Int64(1) << 30)
    static var now: () -> Date = Date.init
    // A copy exists only once its send executed (it is made at execution). Twenty-four hours after it was made,
    // WeChat has long finished reading it, so the next preparation releases it whatever the outcome was.
    // Accepted residual: a manual WeChat retry of a failed upload more than 24 hours later finds no copy.
    private static func expire() throws -> Int64 {
        guard try !occupied().isEmpty else { return 0 }
        return try locked {
            var held: Int64 = 0
            for id in try occupied() {
                let folder = root + "/" + id, children = try FileManager.default.contentsOfDirectory(atPath: folder)
                var directory = stat(), file = stat()
                guard owner(id), children.count == 1, lstat(folder, &directory) == 0, directory.st_uid == geteuid(),
                      lstat(folder + "/" + children[0], &file) == 0, file.st_mode & S_IFMT == S_IFREG, file.st_uid == geteuid()
                else { continue }
                if now().timeIntervalSince1970 - Double(file.st_mtimespec.tv_sec) >= 24 * 3600 {
                    try remove(folder + "/" + children[0], folder)
                } else { held += Int64(file.st_size) }
            }
            return held
        }
    }
    static func reserve(_ path: String, _ id: String) throws -> Self {
        try require(path.hasPrefix("/") && !path.contains("\0") && owner(id), "WECHAT_SEND_CONTENT_INVALID")
        let name = URL(fileURLWithPath: path).lastPathComponent
        try require(!["", ".", "..", "/"].contains(name), "WECHAT_SEND_CONTENT_INVALID")
        let source = try AttachmentIdentity.capture(path), held = try expire()
        // The quota refuses before the owner approves; a reservation itself allocates nothing.
        try require(try occupied().count < limits.copies && held + source.size <= limits.bytes, "WECHAT_ATTACHMENT_SNAPSHOT_LIMIT")
        // The preparation folder makes the copy unique; the leaf keeps the name the recipient sees.
        return Self(source: source, snapshot: nil, snapshot_path: root + "/" + id + "/" + name)
    }
    static func create(_ path: String) throws -> Self {
        try reserve(path, (UUID().uuidString + UUID().uuidString).lowercased().filter { $0 != "-" }).materialize(path)
    }
    var name: String { URL(fileURLWithPath: snapshot_path).lastPathComponent }
    // A send and a release of any copy exclude each other: a release never deletes a copy a running send may paste.
    static func sendLock() throws -> Int32 {
        let path = URL(fileURLWithPath: root).deletingLastPathComponent().appendingPathComponent("send.lock").path
        let lock = open(path, O_CREAT | O_RDWR | O_NOFOLLOW, 0o600)
        try require(lock >= 0, "WECHAT_SEND_LOCK_UNAVAILABLE")
        guard flock(lock, LOCK_EX | LOCK_NB) == 0 else { close(lock); throw Failure.message("WECHAT_SEND_BUSY") }
        return lock
    }
    // CLI boundary of this lifecycle: freeze or reserve a source, or release a frozen copy after an optional settled check.
    static func command(_ arguments: [String], _ data: Data, settled: (String, String, Int) throws -> Void) throws -> [String: Any]? {
        guard arguments == ["--inspect-file"] || arguments == ["--release-file"] else { return nil }
        let object = try JSONSerialization.jsonObject(with: data) as? [String: Any] ?? [:]
        let keys = Set(object.keys)
        if arguments == ["--release-file"] {
            try require(keys == ["file_identity"] || keys == ["file_identity", "settled_in", "named_rows_before"],
                        "WECHAT_SEND_CONTENT_INVALID")
            struct Release: Decodable { let file_identity: AttachmentApproval; let settled_in: String?; let named_rows_before: UInt? }
            let release = try JSONDecoder().decode(Release.self, from: data)
            let lock = try sendLock()
            defer { close(lock) }
            if let chat = release.settled_in {
                guard let rows = release.named_rows_before else { throw Failure.message("WECHAT_SEND_CONTENT_INVALID") }
                try settled(chat, release.file_identity.name, Int(rows))
            }
            try release.file_identity.release()
            return ["released": true]
        }
        try require(keys == ["path"] || keys == ["path", "reserve_only", "preparation_id"], "WECHAT_SEND_CONTENT_INVALID")
        guard let path = object["path"] as? String else { throw Failure.message("WECHAT_SEND_CONTENT_INVALID") }
        do {
            let identity: Self
            if let reserve = object["reserve_only"] {
                try require(CFGetTypeID(reserve as CFTypeRef) == CFBooleanGetTypeID() && (reserve as? Bool) == true,
                            "WECHAT_SEND_CONTENT_INVALID")
                identity = try Self.reserve(path, object["preparation_id"] as? String ?? "")
            } else {
                identity = try create(path)
            }
            return ["file_identity": try JSONSerialization.jsonObject(with: JSONEncoder().encode(identity))]
        } catch Failure.message("WECHAT_ATTACHMENT_SNAPSHOT_LIMIT") {
            return ["not_executed": "WECHAT_ATTACHMENT_SNAPSHOT_LIMIT", "occupied_preparation_ids": try occupied()]
        }
    }
    func materialize(_ path: String) throws -> Self {
        try source.verify(path)
        if snapshot != nil { try verifySnapshot(); return self }
        let folder = try folder(), file = snapshot_path
        return try Self.locked {
            var existing = stat()
            if lstat(folder, &existing) == 0 {
                try verifySnapshot()
                return Self(source: source, snapshot: try AttachmentIdentity.capture(file), snapshot_path: file)
            }
            try require(errno == ENOENT, "WECHAT_ATTACHMENT_STORE_UNAVAILABLE")
            try require(mkdir(folder, 0o700) == 0, "WECHAT_ATTACHMENT_STORE_UNAVAILABLE")
            do {
                let fd = open(file, O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW, 0o600)
                try require(fd >= 0, "WECHAT_ATTACHMENT_STORE_UNAVAILABLE")
                defer { close(fd) }
                let copied = try AttachmentIdentity.capture(path, copyingTo: FileHandle(fileDescriptor: fd, closeOnDealloc: false))
                try require(copied == source, "WECHAT_ATTACHMENT_CHANGED")
                let snapshot = try AttachmentIdentity.capture(file)
                try require(source.size == snapshot.size && source.sha256 == snapshot.sha256, "WECHAT_ATTACHMENT_CHANGED")
                try require(fchmod(fd, 0o400) == 0 && fchflags(fd, UInt32(UF_IMMUTABLE)) == 0 &&
                            chmod(folder, 0o500) == 0 && chflags(folder, UInt32(UF_IMMUTABLE)) == 0,
                            "WECHAT_ATTACHMENT_SEAL_FAILED")
                return Self(source: source, snapshot: snapshot, snapshot_path: file)
            } catch {
                try Self.remove(file, folder)
                throw error
            }
        }
    }
    private func folder() throws -> String {
        let url = URL(fileURLWithPath: snapshot_path), folder = url.deletingLastPathComponent()
        try require(url.path == snapshot_path && folder.deletingLastPathComponent().path == Self.root &&
                    Self.owner(folder.lastPathComponent), "WECHAT_ATTACHMENT_SNAPSHOT_INVALID")
        try require(![".", ".."].contains(url.lastPathComponent), "WECHAT_ATTACHMENT_SNAPSHOT_INVALID")
        return folder.path
    }
    private func verifySnapshot(releasing: Bool = false) throws {
        try Self.checkRoot()
        let folder = try folder()
        var directory = stat(), file = stat()
        try require(lstat(folder, &directory) == 0 && directory.st_mode & S_IFMT == S_IFDIR &&
                    directory.st_uid == geteuid() && (snapshot == nil || directory.st_dev == snapshot!.device),
                    "WECHAT_ATTACHMENT_SNAPSHOT_UNSEALED")
        let mode = directory.st_mode & 0o777
        let sealed = mode == 0o500 && directory.st_flags & UInt32(UF_IMMUTABLE) != 0
        let removing = releasing && directory.st_flags == 0 && (mode == 0o500 || mode == 0o700)
        try require(sealed || removing, "WECHAT_ATTACHMENT_SNAPSHOT_UNSEALED")
        let found = lstat(snapshot_path, &file)
        if releasing && found != 0 {
            try require(errno == ENOENT, "WECHAT_ATTACHMENT_RELEASE_FAILED")
            return // Only the validated, empty UUID directory may remain after unlink.
        }
        try require(found == 0 && file.st_mode & S_IFMT == S_IFREG &&
                    file.st_uid == geteuid() && file.st_mode & 0o777 == 0o400 &&
                    (file.st_flags & UInt32(UF_IMMUTABLE) != 0 || (releasing && file.st_flags == 0)),
                    "WECHAT_ATTACHMENT_SNAPSHOT_UNSEALED")
        if let snapshot { try snapshot.verify(snapshot_path) }
        else {
            let actual = try AttachmentIdentity.capture(snapshot_path)
            try require(actual.size == source.size && actual.sha256 == source.sha256, "WECHAT_ATTACHMENT_CHANGED")
        }
    }
    func verify(_ path: String) throws {
        try source.verify(path)
        if snapshot != nil { try verifySnapshot() }
        else {
            let folder = try folder()
            var info = stat()
            if lstat(folder, &info) == 0 { try verifySnapshot() }
            else { try require(errno == ENOENT, "WECHAT_ATTACHMENT_SNAPSHOT_INVALID") }
        }
    }
    // The preparing owner calls this for proven non-delivery, a settled message, or the owner's read/discard confirmation.
    func release() throws {
        let folder = try folder()
        var rootInfo = stat()
        if lstat(Self.root, &rootInfo) != 0 {
            try require(snapshot == nil && errno == ENOENT, "WECHAT_ATTACHMENT_RELEASE_FAILED")
            return
        }
        try Self.locked {
            var info = stat()
            if lstat(folder, &info) != 0 {
                try require(errno == ENOENT, "WECHAT_ATTACHMENT_RELEASE_FAILED")
                return // A lost acknowledgement can replay the same frozen release safely.
            }
            if snapshot != nil { try verifySnapshot(releasing: true) }
            else {
                try require(info.st_mode & S_IFMT == S_IFDIR && info.st_uid == geteuid(),
                            "WECHAT_ATTACHMENT_RELEASE_FAILED")
                let children = try FileManager.default.contentsOfDirectory(atPath: folder)
                try require(children.isEmpty || children == [URL(fileURLWithPath: snapshot_path).lastPathComponent],
                            "WECHAT_ATTACHMENT_RELEASE_FAILED")
                var file = stat()
                if lstat(snapshot_path, &file) == 0 {
                    try require(file.st_mode & S_IFMT == S_IFREG && file.st_uid == geteuid(),
                                "WECHAT_ATTACHMENT_RELEASE_FAILED")
                    if file.st_flags & UInt32(UF_IMMUTABLE) != 0 { try verifySnapshot(releasing: true) }
                    else {
                        try require(info.st_flags == 0 && info.st_mode & 0o777 == 0o700 &&
                                    [mode_t(0o600), mode_t(0o400)].contains(file.st_mode & 0o777),
                                    "WECHAT_ATTACHMENT_RELEASE_FAILED")
                    }
                } else { try require(errno == ENOENT, "WECHAT_ATTACHMENT_RELEASE_FAILED") }
            }
            try Self.remove(snapshot_path, folder)
        }
    }
    private static func remove(_ file: String, _ folder: String) throws {
        try require(chflags(folder, 0) == 0 && chmod(folder, 0o700) == 0, "WECHAT_ATTACHMENT_RELEASE_FAILED")
        var info = stat()
        if lstat(file, &info) == 0 {
            try require(chflags(file, 0) == 0 && unlink(file) == 0, "WECHAT_ATTACHMENT_RELEASE_FAILED")
        } else { try require(errno == ENOENT, "WECHAT_ATTACHMENT_RELEASE_FAILED") }
        try require(rmdir(folder) == 0, "WECHAT_ATTACHMENT_RELEASE_FAILED")
    }
}
