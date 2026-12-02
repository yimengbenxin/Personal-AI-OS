import Foundation
import MCP

// The local review workflow uses the existing Desktop write gate and platform grant authority.

extension Desktop {
    func presentationChoices() async throws -> Value {
        try checkCommit(generation)
        let device = localDeviceID, epoch = generation
        let run = keynoteRun ?? { [store] input in try await KeynotePresentation.script(input, temporary: store.appendingPathComponent("keynote-process")) }
        let choices = try await Self.offActor { try await KeynotePresentation.discover(device: device, run: run) }
        try checkCommit(epoch)
        return choices
    }
    func presentation(id: Value, name: String, args: [String: Value]) async throws -> Value {
        let run = keynoteRun ?? { [store] input in try await KeynotePresentation.script(input, temporary: store.appendingPathComponent("keynote-process")) }
        guard let target = args["target"], target.objectValue?["target_device_id"] == .string(localDeviceID) else { throw InvalidParams() }
        if name == "presentation_snapshot" {
            let (_, url, fields) = try KeynotePresentation.target(args, device: localDeviceID)
            let epoch = generation, directory = store.appendingPathComponent("presentation-reviews")
            let open = keynoteOpen ?? KeynotePresentation.openCopy
            let check: @Sendable () async throws -> Void = { try await self.checkCommit(epoch) }
            let snapshot = try await Self.offActor { try await KeynotePresentation.snapshot(target, fields: fields, url: url, directory: directory, run: run, open: open, check: check) }
            try checkCommit(epoch)
            return snapshot
        }
        let directory = store.appendingPathComponent("presentation-reviews", isDirectory: true)
        let operation = name == "presentation_apply_text" ? "op:" + (args["idempotency_key"]?.stringValue ?? "") : args["operation_id"]?.stringValue ?? ""
        guard operation.count > 3 else { throw InvalidParams() }
        let operationURL = directory.appendingPathComponent(KeynotePresentation.hash(operation) + ".json")
        if FileManager.default.fileExists(atPath: operationURL.path) {
            let saved = try JSONDecoder().decode(Value.self, from: Data(contentsOf: operationURL))
            guard saved.objectValue?["target"] == target else { throw ToolFailure("PRESENTATION_TARGET_MISMATCH", "操作属于其他文稿") }
            if name == "presentation_apply_text", saved.objectValue?["plan_sha256"] != args["plan"]?.objectValue?["plan_sha256"] { throw ToolFailure("PRESENTATION_PLAN_HASH_MISMATCH", "同一操作不能更换计划") }
            guard let result = saved.objectValue?["result"] else { throw InvalidParams() }
            return result
        }
        if name == "presentation_edit_status" { return try KeynotePresentation.receipt("unknown") }
        let (_, url, fields) = try KeynotePresentation.target(args, device: localDeviceID)
        guard let document = fields["document_id"] else { throw InvalidParams() }
        guard name == "presentation_apply_text", let plan = args["plan"]?.objectValue,
              let planHash = plan["plan_sha256"], let edits = plan["edits"]?.arrayValue,
              let until = args["execution"]?.objectValue?["valid_until"]?.stringValue.flatMap(ToolContract.date),
              plan["target"] == target, plan["workflow"] == "local_review_then_project" else { throw InvalidParams() }
        let raw = try await Self.offActor { try await KeynotePresentation.read(fields: fields, url: url, run: run) }, pages = try KeynotePresentation.pages(raw)
        guard try plan["base_deck_revision"] == .string(KeynotePresentation.digest(.array(pages))) else { throw ToolFailure("PRESENTATION_DECK_CHANGED", "文稿已变化，请重新读取") }
        var unsigned = plan
        unsigned.removeValue(forKey: "plan_sha256")
        guard try planHash == .string(KeynotePresentation.digest(.object(unsigned))) else { throw InvalidParams() }
        let changes = try edits.map { edit -> Value in
            guard let row = edit.objectValue, let page = pages.first(where: { $0.objectValue?["slide_id"] == row["slide_id"] })?.objectValue,
                  page["slide_number"] == row["slide_number"], let element = page["elements"]?.arrayValue?.first(where: { $0.objectValue?["element_id"] == row["element_id"] })?.objectValue,
                  element["text_sha256"] == row["before_text_sha256"], let after = row["after_text"]?.stringValue, let number = row["slide_number"], let elementID = row["element_id"], let before = element["text"],
                  [Value.string("replace_text"), .string("append_paragraph")].contains(row["op"] ?? .null) else { throw ToolFailure("PRESENTATION_TEXT_CHANGED", "幻灯片文字已变化") }
            return ["slide_id": row["slide_id"]!, "slide_number": number, "element_id": elementID, "before_text": before, "after_text": .string(after)]
        }
        // Ask the platform, through this exact live request, to recheck its stored grant and pending plan.
        let epoch = generation
        guard let host, try await host.consent(related: id, message: "验证演示文稿执行授权", execution: args["execution"]) else { throw ToolFailure("PRESENTATION_AUTHORITY_REQUIRED", "平台未确认本次执行授权") }
        try checkCommit(epoch)
        guard until > Date(), try KeynotePresentation.identity(url) == fields["file_identity"]?.stringValue else { throw ToolFailure("PRESENTATION_EXECUTION_EXPIRED", "执行授权已过期或文稿已变化") }
        let current = try await Self.offActor { try await KeynotePresentation.read(fields: fields, url: url, run: run) }
        guard try plan["base_deck_revision"] == .string(KeynotePresentation.digest(.array(KeynotePresentation.pages(current)))) else { throw ToolFailure("PRESENTATION_DECK_CHANGED", "文稿已变化，请重新读取") }
        try checkCommit(epoch)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        // Persist uncertainty before the first effect. Restart/status never repeats a possibly completed edit.
        func persist(_ result: Value) throws {
            let row: Value = ["target": target, "plan_sha256": planHash, "result": result]
            try JSONEncoder().encode(row).write(to: operationURL, options: .atomic)
        }
        try persist(KeynotePresentation.receipt("unknown"))
        let copy = directory.appendingPathComponent(KeynotePresentation.hash(operation) + ".key")
        let open = keynoteOpen ?? KeynotePresentation.openCopy
        let operationInput: [String: Value] = ["document_id": document, "path": .string(url.path), "copy_path": .string(copy.path), "base_slides": raw.objectValue?["slides"] ?? .null, "edits": .array(changes)]
        let check: @Sendable () async throws -> Void = { try await self.checkCommit(epoch) }
        let beforeApply: @Sendable () async throws -> Void = {
            try await self.checkCommit(epoch)
            guard until > Date() else { throw ToolFailure("PRESENTATION_EXECUTION_EXPIRED", "执行授权已过期") }
        }
        let (_, copyHash, savedAt, observedAt) = try await Self.offActor { try await KeynotePresentation.reviewCopy(url: url, copy: copy, operation: operationInput, run: run, open: open, beforeApply: beforeApply, check: check) }
        let at = ISO8601DateFormatter().string(from: observedAt)
        let verified = try edits.map { edit -> (item: Value, check: Value, effect: Value) in
            guard let row = edit.objectValue, let item = row["work_item_id"], let itemID = item.stringValue,
                  let label = row["after_text"], let after = label.stringValue, let before = row["before_text_sha256"],
                  let slide = row["slide_id"], let number = row["slide_number"] else { throw InvalidParams() }
            let ref = Value.string("readback:" + KeynotePresentation.hash(operation + itemID))
            return (
                ["id": item, "label": .string(String(after.prefix(240)).isEmpty ? itemID : String(after.prefix(240))), "state": "succeeded", "effect_refs": [ref], "slide_id": slide, "slide_number": number],
                ["work_item_id": item, "before_text_sha256": before, "after_text_sha256": .string(KeynotePresentation.hash(after)), "saved_at": .string(savedAt), "read_back_at": .string(at), "evidence_ref": ref],
                ["kind": "workspace", "target": .string(copy.absoluteString), "action": "save_review_copy_text", "verification": "verified", "evidence": ref, "ref": ref]
            )
        }
        let items = verified.map(\.item)
        let audit: Value = ["version": 1, "operation_id": .string(operation), "target": target, "plan_sha256": planHash, "revision": plan["revision"]!, "items": .array(items), "checks": .array(verified.map(\.check)), "saved_at": .string(savedAt), "file_sha256": .string(copyHash), "review_status": "awaiting_owner"]
        let result = try KeynotePresentation.receipt("succeeded", content: [try KeynotePresentation.content("edit_result", audit), try KeynotePresentation.content("review_file_url", .string(copy.absoluteString))], items: items, effects: verified.map(\.effect))
        try persist(result)
        return result
    }
}
