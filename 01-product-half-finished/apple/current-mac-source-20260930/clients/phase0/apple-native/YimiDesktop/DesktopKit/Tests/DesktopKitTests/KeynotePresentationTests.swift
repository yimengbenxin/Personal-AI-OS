import AppKit
import CryptoKit
import Foundation
import MCP
import XCTest
@testable import DesktopKit

final class KeynotePresentationTests: XCTestCase {
    func testPlatformCanonicalPlanFixtureAndBundledManifest() throws {
        var root = URL(fileURLWithPath: #filePath)
        while !FileManager.default.fileExists(atPath: root.appendingPathComponent("capability").path), root.path != "/" { root.deleteLastPathComponent() }
        let fixture = try JSONDecoder().decode(Value.self, from: Data(contentsOf: root.appendingPathComponent("capability/packages/meeting-assistant/tests/demo.json")))
        var plan = try XCTUnwrap(fixture.objectValue?["plan"]?.objectValue)
        let expected = plan.removeValue(forKey: "plan_sha256")
        XCTAssertEqual(try KeynotePresentation.digest(.object(plan)), expected?.stringValue)
        for resource in ["presentation-tools.v1"] {
            let authority = try JSONDecoder().decode(Value.self, from: Data(contentsOf: root.appendingPathComponent("integrations/contracts/\(resource).json")))
            XCTAssertEqual(try ToolContract.resource(resource), authority)
        }
    }
    func testSnapshotExportsOnlyAReadBackReviewCopy() async throws {
        for mode in ["success", "large_image", "readback_failure", "invalid_image"] {
            var workspace = URL(fileURLWithPath: #filePath)
            while !FileManager.default.fileExists(atPath: workspace.appendingPathComponent("capability").path), workspace.path != "/" { workspace.deleteLastPathComponent() }
            let root = workspace.appendingPathComponent(".scratch/keynote-snapshot-" + UUID().uuidString)
            try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
            defer { try? FileManager.default.removeItem(at: root) }
            let file = root.appendingPathComponent("source.key")
            try Data("original synthetic document".utf8).write(to: file)
            let native = FakeKeynote(file: file, snapshotMode: mode), wire = KeynoteWire(allowed: true)
            let desktop = try TestDesktop.make(store: root.appendingPathComponent("state"), resources: root)
            await desktop.keynoteFake(native)
            await desktop.start(transport: wire)
            var replies = wire.outgoing.makeAsyncIterator()
            try wire.feed(["id": "choose", "method": "tools/list", "params": ["_meta": ["ai.yimi.presentation.discover": true]]])
            let listingFrame = await replies.next()
            let listing = try JSONDecoder().decode(Value.self, from: XCTUnwrap(listingFrame))
            let target = try XCTUnwrap(listing.objectValue?["result"]?.objectValue?["_meta"]?.objectValue?["ai.yimi.presentation.choices"]?.arrayValue?.first)
            try wire.feed(["id": "snapshot", "method": "tools/call", "params": ["name": "presentation_snapshot", "arguments": ["target": target, "shared_window_id": .null]]])
            let responseFrame = await replies.next()
            let response = try JSONDecoder().decode(Value.self, from: XCTUnwrap(responseFrame))
            let result = try XCTUnwrap(response.objectValue?["result"]?.objectValue)
            XCTAssertEqual(result["isError"] == true, !["success", "large_image"].contains(mode), "\(mode): \(result)")
            XCTAssertEqual(try String(contentsOf: file, encoding: .utf8), "original synthetic document")
            if ["success", "large_image"].contains(mode) {
                let content = try XCTUnwrap(result["structuredContent"]?.objectValue?["content"]?.arrayValue)
                let snapshot = try JSONDecoder().decode(Value.self, from: Data(try XCTUnwrap(content.first?.objectValue?["text"]?.stringValue).utf8))
                let image = try XCTUnwrap(snapshot.objectValue?["image"]?.objectValue)
                XCTAssertEqual(image["source"]?.objectValue?["kind"], "keynote_review_copy_export")
                XCTAssertEqual(image["source"]?.objectValue?["slide_number"], 1)
                XCTAssertEqual(image["source"]?.objectValue?["observed_at"], snapshot.objectValue?["observed_at"])
                XCTAssertTrue(result["content"]?.arrayValue?.contains(where: { $0.objectValue?["type"] == "image" }) == true)
                XCTAssertLessThanOrEqual(try JSONEncoder().encode(response).count, 1_048_576)
                let actions = await native.actions
                XCTAssertEqual(Array(actions.suffix(4)), ["read", "apply", "readback", "read"])
            }
            await desktop.stop()
        }
    }
    func testPackageHashIsStableAndRejectsSymlinks() throws {
        var workspace = URL(fileURLWithPath: #filePath)
        while !FileManager.default.fileExists(atPath: workspace.appendingPathComponent("capability").path), workspace.path != "/" { workspace.deleteLastPathComponent() }
        let package = workspace.appendingPathComponent(".scratch/hash-package-" + UUID().uuidString + ".key")
        try FileManager.default.createDirectory(at: package, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: package) }
        try Data("B".utf8).write(to: package.appendingPathComponent("z"))
        try Data("A".utf8).write(to: package.appendingPathComponent("a"))
        XCTAssertEqual(try KeynotePresentation.savedHash(package), "87eb6c6c4229bf2c873c5deaa3a124346f9a3ef28b6e4d82ec1a4516c2d09693")
        XCTAssertEqual(try KeynotePresentation.savedHash(package.appendingPathComponent("a")), KeynotePresentation.hash("A"))
        try FileManager.default.createSymbolicLink(at: package.appendingPathComponent("link"), withDestinationURL: package.appendingPathComponent("a"))
        XCTAssertThrowsError(try KeynotePresentation.savedHash(package))
    }
    func testCopyReadbackReplayAndDeniedGrant() async throws {
        for (allowed, readbackFails) in [(true, false), (false, false), (true, true)] {
            var workspace = URL(fileURLWithPath: #filePath)
            while !FileManager.default.fileExists(atPath: workspace.appendingPathComponent("capability").path), workspace.path != "/" { workspace.deleteLastPathComponent() }
            let root = workspace.appendingPathComponent(".scratch/keynote-fake-" + UUID().uuidString)
            try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
            defer { try? FileManager.default.removeItem(at: root) }
            let file = root.appendingPathComponent("source.key")
            try Data("original synthetic document".utf8).write(to: file)
            let native = FakeKeynote(file: file, readbackFails: readbackFails), wire = KeynoteWire(allowed: allowed)
            let desktop = try TestDesktop.make(store: root.appendingPathComponent("state"), resources: root)
            await desktop.keynoteFake(native)
            await desktop.start(transport: wire)
            var replies = wire.outgoing.makeAsyncIterator()
            try wire.feed(["id": "poll", "method": "tools/list", "params": [:]])
            _ = await replies.next()
            let initialCount = await native.actions.count
            XCTAssertEqual(initialCount, 0, "ordinary context polling must not discover documents")
            try wire.feed(["id": "choose", "method": "tools/list", "params": ["_meta": ["ai.yimi.presentation.discover": true]]])
            let listingFrame = await replies.next()
            let listing = try JSONDecoder().decode(Value.self, from: XCTUnwrap(listingFrame))
            let target = try XCTUnwrap(listing.objectValue?["result"]?.objectValue?["_meta"]?.objectValue?["ai.yimi.presentation.choices"]?.arrayValue?.first)
            if allowed && !readbackFails, let export = ProcessInfo.processInfo.environment["KEYNOTE_TEST_SNAPSHOT_PATH"] {
                let input: Value = ["target": target, "shared_window_id": .null]
                try wire.feed(["id": "snapshot", "method": "tools/call", "params": ["name": "presentation_snapshot", "arguments": input]])
                let frame = await replies.next()
                let response = try JSONDecoder().decode(Value.self, from: XCTUnwrap(frame))
                try JSONEncoder().encode(Value.object(["arguments": input, "result": try XCTUnwrap(response.objectValue?["result"])]))
                    .write(to: URL(fileURLWithPath: export))
            }
            let raw = await native.tree()
            let pages = try KeynotePresentation.pages(raw)
            var plan: [String: Value] = ["version": 1, "plan_id": "plan:test", "revision": 1, "target": target, "scope_session_id": "scope:test", "base_deck_revision": .string(try KeynotePresentation.digest(.array(pages))), "workflow": "local_review_then_project", "preview_items": ["new"], "edits": [["work_item_id": "item:test", "slide_id": "slide:1", "slide_number": 1, "element_id": "text:1", "op": "replace_text", "before_text_sha256": .string(KeynotePresentation.hash("old")), "after_text": "new", "basis_refs": ["fact:test"]]]]
            plan["plan_sha256"] = .string(try KeynotePresentation.digest(.object(plan)))
            let execution: Value = ["principal_id": "owner:test", "grant_id": "grant:test", "confirmation_id": "confirm:test", "scope_session_id": "scope:test", "target_id": try XCTUnwrap(target.objectValue?["target_id"]), "target_device_id": "mac:fake", "operation_kind": "document.text.update", "valid_until": .string(ISO8601DateFormatter().string(from: Date().addingTimeInterval(300))), "plan_sha256": try XCTUnwrap(plan["plan_sha256"])]
            let args: Value = ["target": target, "plan": .object(plan), "execution": execution, "idempotency_key": "copy:test"]
            try wire.feed(["id": "apply", "method": "tools/call", "params": ["name": "presentation_apply_text", "arguments": args]])
            let resultFrame = await replies.next()
            let result = try JSONDecoder().decode(Value.self, from: XCTUnwrap(resultFrame))
            XCTAssertEqual(result.objectValue?["result"]?.objectValue?["isError"] == true, !allowed || readbackFails, result.description)
            XCTAssertEqual(try String(contentsOf: file, encoding: .utf8), "original synthetic document")
            let actions = await native.actions
            XCTAssertEqual(actions.contains("apply"), allowed)
            XCTAssertEqual(actions.contains("readback"), allowed)
            if allowed {
                if !readbackFails, let export = ProcessInfo.processInfo.environment["KEYNOTE_TEST_RESULT_PATH"] {
                    try JSONEncoder().encode(Value.object(["arguments": args, "result": try XCTUnwrap(result.objectValue?["result"])])).write(to: URL(fileURLWithPath: export))
                }
                try wire.feed(["id": "replay", "method": "tools/call", "params": ["name": "presentation_apply_text", "arguments": args]])
                _ = await replies.next()
                let repeated = await native.actions
                XCTAssertEqual(repeated, actions, "replay must not execute again")
                try FileManager.default.removeItem(at: file)
                try wire.feed(["id": "status", "method": "tools/call", "params": ["name": "presentation_edit_status", "arguments": ["target": target, "operation_id": "op:copy:test"]]])
                let statusFrame = await replies.next()
                let status = try JSONDecoder().decode(Value.self, from: XCTUnwrap(statusFrame))
                XCTAssertEqual(status.objectValue?["result"]?.objectValue?["structuredContent"]?.objectValue?["status"]?.objectValue?["state"], .string(readbackFails ? "unknown" : "succeeded"))
                let afterStatus = await native.actions
                XCTAssertEqual(afterStatus, repeated, "status must work without the source and never replay effects")
            }
            await desktop.stop()
        }
    }
}

private actor FakeKeynote {
    let file: URL
    var actions: [String] = []
    let readbackFails: Bool
    let snapshotMode: String
    init(file: URL, readbackFails: Bool = false, snapshotMode: String = "success") { self.file = file; self.readbackFails = readbackFails; self.snapshotMode = snapshotMode }
    func tree() -> Value { ["slides": [["slide_id": "slide:1", "slide_number": 1, "elements": [["element_id": "text:1", "text": "old", "bbox": [0, 0, 1, 1]]]]], "current_slide": "slide:1", "playing": false] }
    func run(_ input: Value) throws -> Value {
        let action = try XCTUnwrap(input.objectValue?["action"]?.stringValue)
        actions.append(action)
        if action == "discover" { return [["document_id": "document:1", "path": .string(file.path), "display_name": "Synthetic.key"]] }
        if action == "read" { return tree() }
        let copy = URL(fileURLWithPath: try XCTUnwrap(input.objectValue?["copy_path"]?.stringValue))
        XCTAssertNotEqual(copy, file)
        let snapshot = input.objectValue?["slide_id"] != nil
        if snapshot {
            XCTAssertEqual(input.objectValue?["edits"], .array([]))
            XCTAssertEqual(input.objectValue?["base_slides"], tree().objectValue?["slides"])
            XCTAssertEqual(input.objectValue?["slide_id"], "slide:1")
            XCTAssertEqual(input.objectValue?["slide_number"], 1)
            XCTAssertEqual(try String(contentsOf: copy, encoding: .utf8), "original synthetic document")
        }
        if action == "readback", snapshot {
            if snapshotMode == "readback_failure" { throw ToolFailure("PRESENTATION_READBACK_FAILED", "synthetic readback failure") }
            XCTAssertEqual(try String(contentsOf: copy, encoding: .utf8), "original synthetic document")
            let directory = URL(fileURLWithPath: try XCTUnwrap(input.objectValue?["export_path"]?.stringValue))
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            let large = snapshotMode == "large_image"
            let bitmap = try XCTUnwrap(NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: large ? 1600 : 2, pixelsHigh: large ? 1200 : 2, bitsPerSample: 8, samplesPerPixel: 3, hasAlpha: false, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0))
            if large {
                let pixels = try XCTUnwrap(bitmap.bitmapData)
                var seed: UInt32 = 1
                for index in 0..<(bitmap.bytesPerRow * bitmap.pixelsHigh) { seed = 1664525 &* seed &+ 1013904223; pixels[index] = UInt8(truncatingIfNeeded: seed >> 24) }
            }
            let data = snapshotMode == "invalid_image" ? Data("invalid".utf8) : try XCTUnwrap(bitmap.representation(using: .jpeg, properties: [:]))
            try data.write(to: directory.appendingPathComponent("slide.jpg"))
        }
        if action == "apply", !snapshot { try Data("saved new".utf8).write(to: copy) }
        if action == "readback", !snapshot, readbackFails { throw ToolFailure("PRESENTATION_READBACK_FAILED", "synthetic readback failure") }
        if action == "readback", !snapshot { XCTAssertEqual(try String(contentsOf: copy, encoding: .utf8), "saved new") }
        return ["verified": true]
    }
}
private extension Desktop {
    func keynoteFake(_ native: FakeKeynote) {
        keynoteRun = { try await native.run($0) }
        keynoteOpen = { _ in }
    }
}
private final class KeynoteWire: DesktopTransport, @unchecked Sendable {
    let inbound = AsyncStream<DesktopFrame>.makeStream()
    let outgoingPipe = AsyncStream<Data>.makeStream()
    var outgoing: AsyncStream<Data> { outgoingPipe.stream }
    let allowed: Bool
    var auditDeviceID: String? { "mac:fake" }
    init(allowed: Bool) { self.allowed = allowed }
    func feed(_ value: Value) throws {
        var frame = try XCTUnwrap(value.objectValue); frame["jsonrpc"] = "2.0"
        inbound.continuation.yield(DesktopFrame(try JSONEncoder().encode(Value.object(frame))))
    }
    func send(_ frame: Data) async throws {
        let value = try JSONDecoder().decode(Value.self, from: frame)
        if value.objectValue?["method"] == "elicitation/create" {
            XCTAssertNotNil(value.objectValue?["params"]?.objectValue?["_meta"]?.objectValue?["paios/presentationExecution"])
            try feed(["id": try XCTUnwrap(value.objectValue?["id"]), "result": ["action": .string(allowed ? "accept" : "decline")]])
        } else { outgoingPipe.continuation.yield(frame) }
    }
    func frames() -> AsyncStream<DesktopFrame> { inbound.stream }
    func upload(file: URL, attributes: [String: String]) async throws { throw DesktopError.unavailable }
    func downloads() -> AsyncStream<DesktopIncomingFile> { AsyncStream { $0.finish() } }
}
