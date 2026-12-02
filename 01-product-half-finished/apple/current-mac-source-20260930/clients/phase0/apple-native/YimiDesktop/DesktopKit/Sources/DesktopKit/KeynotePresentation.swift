import AppKit
import CryptoKit
import ImageIO
import MCP
import UniformTypeIdentifiers

/// Fixed native presentation operations. ScopeGrants remains the platform authorization authority.
enum KeynotePresentation {
    static func json(_ value: Value) throws -> String {
        String(decoding: try JSONEncoder().encode(value), as: UTF8.self)
    }
    static func canonical(_ value: Value) throws -> Data {
        try JSONSerialization.data(withJSONObject: JSONSerialization.jsonObject(with: JSONEncoder().encode(value)), options: [.sortedKeys, .withoutEscapingSlashes])
    }
    static func hash(_ value: String) -> String { SHA256.hash(data: Data(value.utf8)).map { String(format: "%02x", $0) }.joined() }
    static func digest(_ value: Value) throws -> String { hash(String(decoding: try canonical(value), as: UTF8.self)) }
    static func savedHash(_ url: URL) throws -> String {
        let keys: Set<URLResourceKey> = [.isDirectoryKey, .isRegularFileKey, .isSymbolicLinkKey]
        let values = try url.resourceValues(forKeys: keys)
        guard values.isSymbolicLink != true else { throw InvalidParams() }
        if values.isDirectory == true {
            var enumerationError: Error?
            guard let files = FileManager.default.enumerator(at: url, includingPropertiesForKeys: Array(keys), errorHandler: { _, error in enumerationError = error; return false }) else { throw InvalidParams() }
            var entries: [(String, URL)] = []
            for case let child as URL in files {
                let item = try child.resourceValues(forKeys: keys)
                guard item.isSymbolicLink != true else { throw InvalidParams() }
                if item.isRegularFile == true { entries.append((String(child.path.dropFirst(url.path.count + 1)), child)) }
                else if item.isDirectory != true { throw InvalidParams() }
            }
            if let enumerationError { throw enumerationError }
            var bytes = Data()
            for (path, child) in entries.sorted(by: { $0.0.utf8.lexicographicallyPrecedes($1.0.utf8) }) {
                bytes.append(contentsOf: path.utf8); bytes.append(0)
                bytes.append(contentsOf: try savedHash(child).utf8); bytes.append(0)
            }
            return SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
        }
        guard values.isRegularFile == true else { throw InvalidParams() }
        let file = try FileHandle(forReadingFrom: url); defer { try? file.close() }
        var hash = SHA256()
        while let data = try file.read(upToCount: 1048576), !data.isEmpty { hash.update(data: data) }
        return hash.finalize().map { String(format: "%02x", $0) }.joined()
    }
    static func identity(_ url: URL) throws -> String {
        let attributes = try FileManager.default.attributesOfItem(atPath: url.path)
        guard let device = attributes[.systemNumber] as? NSNumber, let inode = attributes[.systemFileNumber] as? NSNumber else { throw InvalidParams() }
        return "\(device):\(inode)"
    }
    static func script(_ input: Value, temporary: URL) async throws -> Value {
        guard !NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.iWork.Keynote").isEmpty else {
            if input.objectValue?["action"] == "discover" { return [] }
            throw ToolFailure("KEYNOTE_NOT_RUNNING", "请先打开 Keynote 文稿")
        }
        guard let resource = Bundle.module.url(forResource: "keynote", withExtension: "js") else { throw InvalidParams() }
        let command = AndroidCommand(URL(fileURLWithPath: "/usr/bin/osascript"), ["-l", "JavaScript", resource.path, try json(input)])
        let output = try await AndroidProcesses(temporary: temporary).output(command, timeout: .seconds(90))
        guard output.utf8.count <= 262144 else { throw ToolFailure("GUARD_TOO_LARGE", "文稿文字超过读取上限") }
        return try JSONDecoder().decode(Value.self, from: Data(output.utf8))
    }
    @MainActor static func openCopy(_ url: URL) async throws {
        guard let application = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.iWork.Keynote").first?.bundleURL else { throw ToolFailure("KEYNOTE_NOT_RUNNING", "Keynote 未运行") }
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.activates = false
        configuration.addsToRecentItems = false
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            NSWorkspace.shared.open([url], withApplicationAt: application, configuration: configuration) { _, error in
                if let error { continuation.resume(throwing: error) } else { continuation.resume() }
            }
        }
    }
    static func receipt(_ state: String, content: [Value] = [], items: [Value]? = nil, effects: [Value] = []) throws -> Value {
        var body: [String: Value] = ["receipt": 1, "status": ["state": .string(state)], "effects": .array(effects), "values": [], "content": .array(content), "unknowns": [], "next": ["retry": .string(state == "unknown" ? "after_check" : "forbidden"), "waiting_on": "none"]]
        if let items { body["work_items"] = .array(items) }
        return try ToolContract.result(.object(body))
    }
    static func content(_ key: String, _ value: Value) throws -> Value { ["key": .string(key), "text": .string(try json(value)), "provenance": "observed"] }
    static func discover(device: String, run: (Value) async throws -> Value) async throws -> Value {
        guard let docs = (try await run(["action": "discover"])).arrayValue else { throw InvalidParams() }
        let targets = try docs.map { row -> Value in
            guard let object = row.objectValue, let path = object["path"]?.stringValue, path.hasPrefix("/"),
                  let document = object["document_id"], document.stringValue != nil, let label = object["display_name"], label.stringValue != nil else { throw ToolFailure("PRESENTATION_SAVE_REQUIRED", "请先保存打开的 Keynote 文稿") }
            let url = URL(fileURLWithPath: path), fileID = try identity(url)
            return ["kind": "keynote-local", "app_bundle_id": "com.apple.iWork.Keynote", "target_device_id": .string(device), "target_id": .string("keynote:" + hash(device + ":" + fileID)), "document_id": document, "file_identity": .string(fileID), "file_url": .string(url.absoluteString), "display_name": label]
        }
        return .array(targets)
    }
    static func target(_ args: [String: Value], device: String) throws -> (Value, URL, [String: Value]) {
        guard let target = args["target"], let fields = target.objectValue,
              fields["kind"] == "keynote-local", fields["app_bundle_id"] == "com.apple.iWork.Keynote",
              fields["target_device_id"] == .string(device), let raw = fields["file_url"]?.stringValue,
              let url = URL(string: raw), url.isFileURL, url.pathExtension.lowercased() == "key",
              try fields["file_identity"] == .string(identity(url)), fields["document_id"]?.stringValue != nil,
              fields["target_id"] == .string("keynote:" + hash(device + ":" + (try identity(url)))),
              url.query == nil, url.fragment == nil, url.host?.isEmpty != false else { throw ToolFailure("PRESENTATION_TARGET_MISMATCH", "文稿身份已变化") }
        return (target, url, fields)
    }
    static func read(fields: [String: Value], url: URL, run: (Value) async throws -> Value) async throws -> Value {
        guard let document = fields["document_id"] else { throw InvalidParams() }
        return try await run(["action": "read", "document_id": document, "path": .string(url.path)])
    }
    static func pages(_ raw: Value) throws -> [Value] {
        guard let slides = raw.objectValue?["slides"]?.arrayValue else { throw InvalidParams() }
        return try slides.map { slide in
            guard var page = slide.objectValue, let elements = page["elements"]?.arrayValue else { throw InvalidParams() }
            page["elements"] = .array(try elements.map { item in
                guard let source = item.objectValue, let element = source["element_id"], let text = source["text"]?.stringValue, let bbox = source["bbox"] else { throw InvalidParams() }
                return ["element_id": element, "kind": "text", "text": .string(text), "text_sha256": .string(hash(text)), "bbox": bbox, "text_style_ref": "style:unavailable"]
            })
            return .object(page)
        }
    }
    static func reviewCopy(url: URL, copy: URL, operation: [String: Value],
                           run: (Value) async throws -> Value, open: (URL) async throws -> Void,
                           beforeApply: () async throws -> Void, check: () async throws -> Void) async throws -> (String, String, String, Date) {
        let sourceHash = try savedHash(url)
        try FileManager.default.copyItem(at: url, to: copy)
        guard try savedHash(copy) == sourceHash else { throw ToolFailure("PRESENTATION_COPY_CHANGED", "审阅副本与源文件不一致") }
        try await open(copy)
        try await beforeApply()
        var input = operation
        input["action"] = "apply"
        guard try await run(.object(input)).objectValue?["verified"] == true else { throw ToolFailure("PRESENTATION_READBACK_FAILED", "审阅副本未保存") }
        let savedAt = ISO8601DateFormatter().string(from: Date())
        let beforeExport = input["export_path"] == nil ? nil : try savedHash(copy)
        try await check()
        try await open(copy)
        input["action"] = "readback"
        guard try await run(.object(input)).objectValue?["verified"] == true else { throw ToolFailure("PRESENTATION_READBACK_FAILED", "保存回读未确认") }
        let observedAt = Date()
        try await check()
        let copyHash = try savedHash(copy)
        guard beforeExport == nil || beforeExport == copyHash else { throw ToolFailure("PRESENTATION_DECK_CHANGED", "文稿已变化，请重新读取") }
        return (sourceHash, copyHash, savedAt, observedAt)
    }
    static func snapshot(_ target: Value, fields: [String: Value], url: URL, directory: URL,
                         run: (Value) async throws -> Value, open: (URL) async throws -> Void,
                         check: () async throws -> Void) async throws -> Value {
        let raw = try await read(fields: fields, url: url, run: run), slides = try pages(raw)
        guard let current = raw.objectValue?["current_slide"], let slide = slides.first(where: { $0.objectValue?["slide_id"] == current })?.objectValue else { throw ToolFailure("PRESENTATION_SELECTION_UNAVAILABLE", "无法读取当前幻灯片") }
        guard let document = fields["document_id"], let number = slide["slide_number"], let elements = slide["elements"] else { throw InvalidParams() }
        let revision = try digest(.array(slides))
        let root = directory.appendingPathComponent("snapshot-" + UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let copy = root.appendingPathComponent("review.key"), output = root.appendingPathComponent("images", isDirectory: true)
        let operation: [String: Value] = ["document_id": document, "path": .string(url.path), "copy_path": .string(copy.path), "base_slides": raw.objectValue?["slides"] ?? .null, "edits": [], "slide_id": current, "slide_number": number, "export_path": .string(output.path)]
        let (sourceHash, copyHash, _, observedAt) = try await reviewCopy(url: url, copy: copy, operation: operation, run: run, open: open, beforeApply: check, check: check)
        let after = try await read(fields: fields, url: url, run: run)
        guard after == raw, try savedHash(url) == sourceHash else { throw ToolFailure("PRESENTATION_DECK_CHANGED", "文稿已变化，请重新读取") }
        let files = try FileManager.default.contentsOfDirectory(at: output, includingPropertiesForKeys: [.fileSizeKey, .isRegularFileKey])
        guard files.count == 1, let file = files.first, let properties = try? file.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey]),
              properties.isRegularFile == true, let size = properties.fileSize, size > 0, size <= 25 * 1024 * 1024 else { throw ToolFailure("PRESENTATION_IMAGE_INVALID", "无法确认导出的幻灯片图片") }
        let data = try Data(contentsOf: file)
        let options: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true, kCGImageSourceThumbnailMaxPixelSize: 768]
        guard let source = CGImageSourceCreateWithData(data as CFData, nil), CGImageSourceGetType(source) as String? == UTType.jpeg.identifier,
              let thumbnail = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary),
              let jpeg = NSBitmapImageRep(cgImage: thumbnail).representation(using: .jpeg, properties: [.compressionFactor: 0.45]),
              jpeg.count <= 300 * 1024 else { throw ToolFailure("PRESENTATION_IMAGE_INVALID", "无法确认导出的幻灯片图片") }
        let width = thumbnail.width, height = thumbnail.height
        let now = observedAt, formatter = ISO8601DateFormatter(), at = formatter.string(from: now)
        let imageHash = SHA256.hash(data: jpeg).map { String(format: "%02x", $0) }.joined()
        let image: Value = ["target_id": fields["target_id"]!, "target_device_id": fields["target_device_id"]!, "image_ref": .string("mac-image:" + UUID().uuidString.replacingOccurrences(of: "-", with: "")), "sha256": .string(imageHash), "mime": "image/jpeg", "width": .int(width), "height": .int(height), "captured_at": .string(at), "expires_at": .string(formatter.string(from: now.addingTimeInterval(60))), "source": ["kind": "keynote_review_copy_export", "file_sha256": .string(copyHash), "slide_id": current, "slide_number": number, "deck_revision": .string(revision), "observed_at": .string(at)]]
        let outline: Value = ["version": 1, "target": target, "deck_revision": .string(revision), "observed_at": .string(at), "source": "document_tree", "slides": .array(slides)]
        let snapshot: Value = ["version": 1, "target": target, "deck_revision": .string(revision), "observed_at": .string(at), "presentation_id": document, "mode": .string(raw.objectValue?["playing"] == true ? "slideshow" : "editing"), "slide_id": current, "slide_number": number, "page_source": .string(raw.objectValue?["playing"] == true ? "slideshow_state" : "document_selection"), "cross_check": "unavailable", "image": image, "elements": elements]
        var result = try receipt("succeeded", content: [try content("slide_snapshot", snapshot), try content("deck_outline", outline)]).objectValue!
        result["content"] = .array(result["content"]!.arrayValue! + [["type": "image", "mimeType": "image/jpeg", "data": .string(jpeg.base64EncodedString())]])
        return .object(result)
    }
}
