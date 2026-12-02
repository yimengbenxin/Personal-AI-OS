import AppKit
import Combine
import SwiftUI
import XCTest

final class DesktopModelSettingsRenderingTests: XCTestCase {
    func testMissingMacKeyIsUnregistered() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let storage = DesktopSecureEnclaveKeyStorage(deviceID: "fixture", directory: directory)
        let keys = AssistantPaymentKeys(deviceID: "fixture", storage: storage)
        XCTAssertThrowsError(try keys.publicKey(role: .modelSettings)) { error in
            guard case AssistantPaymentKeys.KeyError.missing = error else { return XCTFail("Expected missing key") }
        }
        XCTAssertFalse(FileManager.default.fileExists(atPath: directory.path))
    }

    @MainActor
    func testAuthorizationAndActivationScreensRenderWithoutWindows() async throws {
        let windows = NSApp?.windows.count ?? 0
        for (name, authorized, status) in [
            ("unauthorized", false, "effective"), ("pending", true, "pending"),
            ("effective", true, "effective"), ("failed", true, "failed")
        ] {
            let fixture = ModelSettingsRenderingServer(authorized: authorized, status: status)
            let model = try await connected(fixture)
            XCTAssertEqual(model.authorized, authorized)
            XCTAssertEqual(model.snapshot?.groups["brain"]?.status, status)
            if status == "failed" { XCTAssertEqual(model.snapshot?.activationText, "应用失败，仍用原设置") }
            try render(DesktopModelSettingsView(model: model, onPublishKey: { _ in }), name: name, size: CGSize(width: 760, height: 760))
        }
        XCTAssertEqual(NSApp?.windows.count ?? 0, windows)
    }

    @MainActor
    func testThreeRoutePickersRenderForExport() async throws {
        let model = try await connected(ModelSettingsRenderingServer(authorized: true, status: "effective"))
        let snapshot = try XCTUnwrap(model.snapshot)
        let display = ModelSettingsPresentation(snapshot: snapshot)
        _ = NSApplication.shared
        for role in [try XCTUnwrap(display.role("brain")), try XCTUnwrap(display.callRole), try XCTUnwrap(display.role("delegation"))] {
            for scheme in [ColorScheme.light, .dark] {
                let loaded = expectation(description: "catalog for " + role.id)
                let observation = model.$catalog.dropFirst().compactMap { $0 }.prefix(1).sink { _ in loaded.fulfill() }
                let host = NSHostingView(rootView: Form { ModelSettingsRoutePicker(model: model, role: role) { _ in } }
                    .frame(width: 620, height: 260).background(Color(nsColor: .windowBackgroundColor))
                    .environment(\.colorScheme, scheme))
                host.appearance = NSAppearance(named: scheme == .light ? .aqua : .darkAqua)
                host.frame = NSRect(x: 0, y: 0, width: 620, height: 260)
                host.layoutSubtreeIfNeeded()
                await fulfillment(of: [loaded], timeout: 3)
                withExtendedLifetime(observation) {}
                await Task.yield()
                host.layoutSubtreeIfNeeded(); host.displayIfNeeded()
                let bitmap = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
                host.cacheDisplay(in: host.bounds, to: bitmap)
                if let path = ProcessInfo.processInfo.environment["YIMI_MODEL_SETTINGS_UI_EXPORT_DIR"]
                    ?? ProcessInfo.processInfo.environment["TEST_RUNNER_YIMI_MODEL_SETTINGS_UI_EXPORT_DIR"] {
                    let directory = URL(fileURLWithPath: path, isDirectory: true)
                    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
                    let png = try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
                    try png.write(to: directory.appendingPathComponent("route-" + role.id + (scheme == .light ? "-light.png" : "-dark.png")))
                }
            }
        }
    }

    @MainActor
    func testModelDetailRendersForExport() async throws {
        let fixture = ModelSettingsRenderingServer(authorized: true, status: "effective")
        let model = try await connected(fixture)
        let snapshot = try XCTUnwrap(model.snapshot)
        let provider = try XCTUnwrap(snapshot.providers.first)
        let group = try XCTUnwrap(ModelSettingsPresentation(snapshot: snapshot).models(for: provider).first)
        try render(DesktopModelDetailView(model: model, group: group), name: "model-detail", size: CGSize(width: 560, height: 590))
        try render(DesktopModelKeyView(model: model, provider: nil).frame(height: 300).background(Yimi.paper),
            name: "add-provider", size: CGSize(width: 480, height: 300))
    }

    @MainActor
    func testPagedFrozenConfirmationRendersCompleteDiff() async throws {
        let fixture = ModelSettingsRenderingServer(authorized: true, status: "effective")
        let model = try await connected(fixture)
        let role = try XCTUnwrap(model.snapshot?.roles.first)
        await model.prepareRoutes(roles: [role], summary: "渲染冻结确认")
        let review = try XCTUnwrap(model.review)
        XCTAssertEqual(review.pageCount, 2)
        XCTAssertEqual(review.after.providers.count, 5)
        XCTAssertEqual(review.after.roles.count, 3)
        XCTAssertEqual(review.after.credentials.count, 1)
        XCTAssertTrue(review.changes.contains { $0.after.contains("render-model-v2") })
        XCTAssertTrue(review.payloadText.contains("render-model-v2"))
        let windows = NSApp?.windows.count ?? 0
        try render(DesktopModelSettingsReviewView(model: model, review: review), name: "frozen-paged", size: CGSize(width: 720, height: 780))
        XCTAssertEqual(NSApp?.windows.count ?? 0, windows)
        XCTAssertFalse(fixture.operations.contains("model_settings_commit"))
    }

    @MainActor
    private func connected(_ fixture: ModelSettingsRenderingServer) async throws -> AssistantModelSettingsModel {
        let model = AssistantModelSettingsModel(sender: { data, id, _ in try fixture.reply(data, id: id) })
        let finished = expectation(description: "server settings read")
        let observation = model.$busy.dropFirst().filter { !$0 }.prefix(1).sink { _ in finished.fulfill() }
        model.receive(.attached(CentralTransportBinding(sessionID: "rendering", deviceID: "render-mac", connectionEpoch: "1",
            expectedGatewayIdentity: "gateway", maxPacketBytes: 12288, deviceClass: "mac")))
        await fulfillment(of: [finished], timeout: 3)
        withExtendedLifetime(observation) {}
        XCTAssertNil(model.error)
        XCTAssertNotNil(model.snapshot)
        return model
    }

    @MainActor
    private func render<V: View>(_ view: V, name: String, size: CGSize) throws {
        for scheme in [ColorScheme.light, .dark] {
            try renderVariant(view, name: name + (scheme == .light ? "-light" : "-dark"), size: size, scheme: scheme)
        }
    }

    @MainActor
    private func renderVariant<V: View>(_ view: V, name: String, size: CGSize, scheme: ColorScheme) throws {
        let png = try DesktopUIRenderer.png(view, size: size, scheme: scheme)
        let bitmap = try XCTUnwrap(NSBitmapImageRep(data: png))
        XCTAssertEqual(bitmap.pixelsWide, Int(size.width) * 2)
        XCTAssertEqual(bitmap.pixelsHigh, Int(size.height) * 2)
        var samples = Set<String>(), middle = Set<String>()
        for x in stride(from: 0, to: bitmap.pixelsWide, by: 11) {
            for y in stride(from: 0, to: bitmap.pixelsHigh, by: 13) {
                if let color = bitmap.colorAt(x: x, y: y) {
                    samples.insert(color.description)
                    if y >= bitmap.pixelsHigh / 4, y < bitmap.pixelsHigh * 3 / 4 { middle.insert(color.description) }
                }
            }
        }
        XCTAssertGreaterThan(samples.count, 3, "Blank settings snapshot: " + name)
        XCTAssertGreaterThan(middle.count, 3, "Settings content was not rendered: " + name)
        if let path = ProcessInfo.processInfo.environment["YIMI_MODEL_SETTINGS_UI_EXPORT_DIR"]
            ?? ProcessInfo.processInfo.environment["TEST_RUNNER_YIMI_MODEL_SETTINGS_UI_EXPORT_DIR"] {
            let directory = URL(fileURLWithPath: path, isDirectory: true)
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            try png.write(to: directory.appendingPathComponent(name + ".png"))
        }
    }
}

@MainActor
private final class ModelSettingsRenderingServer {
    let authorized: Bool
    let status: String
    var operations: [String] = []
    init(authorized: Bool, status: String) { self.authorized = authorized; self.status = status }

    func reply(_ data: Data, id: String) throws -> CentralTextPacket {
        let input = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        let operation = try XCTUnwrap(input["operation"] as? String)
        operations.append(operation)
        let request = input["request"] as? [String: Any] ?? [:]
        var response: [String: Any] = ["schema_version": "paios.central.text-envelope.v1", "operation": "model_settings_receipt",
            "session_id": "rendering", "control_id": id, "ok": true]
        switch operation {
        case "model_settings_read":
            response["result"] = page(frozen: request["draft_id"] != nil, offset: request["offset"] as? Int ?? 0)
        case "model_settings_watch":
            var group: [String: Any] = ["desired": 1, "effective": status == "effective" ? 1 : 0, "status": status]
            if status == "failed" { group["error"] = "示例激活失败" }
            response["result"] = ["environment_id": "render", "desired": 1, "groups": ["brain": group],
                "call": ["provider_ref": "dashscope-paios", "provider_name": "DashScope", "model_id": "render-voice", "voice": "voice-one"]]
        case "model_settings_challenge":
            if authorized { response["result"] = ["nonce": String(repeating: "A", count: 43), "expires_in_ms": 300000] }
            else { response["ok"] = false; response["error_code"] = "MODEL_SETTINGS_MAC_UNAUTHORIZED" }
        case "model_settings_catalog":
            let provider = request["provider_ref"] as? String ?? "render-provider"
            let item: [String: Any] = provider == "dashscope-paios" ?
                ["id": "render-voice", "source": "configured", "purpose": "realtime_voice", "voices": ["voice-one"],
                 "dialect": "nested-audio", "transcription_model": "speech-model"] :
                ["id": "render-model", "source": "configured", "purpose": "text", "reasoning_efforts": ["low", "high"]]
            response["result"] = ["draft_id": "render-draft", "change_sha256": String(repeating: "a", count: 64),
                "provider_ref": provider, "status": "available", "source": "configured",
                "fetched_at": "2026-11-18", "safe_error": "provider_no_list", "models": [item]]
        case "model_settings_draft":
            response["result"] = ["draft_id": "render-draft", "action": "commit", "principal_id": "render-owner",
                "expected_revision": 1, "change_sha256": String(repeating: "a", count: 64),
                "expires_at_ms": Date().addingTimeInterval(300).timeIntervalSince1970 * 1000]
        default: XCTFail("Unexpected settings operation: " + operation); throw CentralTextError.invalidPacket
        }
        return try AssistantCentralTextWire.decode(JSONSerialization.data(withJSONObject: response))
    }

    private func page(frozen: Bool, offset: Int) -> [String: Any] {
        let providers: [[String: Any]] = [
            ["id": "render-provider", "display_name": "DeepSeek", "wire_protocol": "chat_completions", "base_url": "https://models.example.test/v1", "credential_ref": "render-key", "catalog_capability": "unavailable",
             "models": [["id": "render-model", "purpose": "text", "reasoning_efforts": ["low", "high"]]]],
            ["id": "opencode-go-paios", "display_name": "OpenCode Go", "wire_protocol": "chat_completions", "base_url": "https://opencode.example.test/v1", "credential_ref": "opencode"],
            ["id": "siliconflow-paios", "display_name": "SiliconFlow", "wire_protocol": "chat_completions", "base_url": "https://siliconflow.example.test/v1", "credential_ref": "siliconflow"],
            ["id": "dashscope-paios", "display_name": "DashScope", "wire_protocol": "dashscope_realtime", "base_url": "wss://dashscope.example.test/v1", "credential_ref": "dashscope", "region": "cn-beijing", "catalog_capability": "unavailable",
             "models": [["id": "render-voice", "purpose": "realtime_voice", "voices": ["voice-one"],
                         "dialect": "nested-audio", "transcription_model": "speech-model"]]],
            ["id": "executor-deepseek", "display_name": "手机执行器", "wire_protocol": "chat_completions", "base_url": "https://models.example.test/v1", "credential_ref": "render-key"]]
        let role: [String: Any] = ["id": "brain", "profile": "owner", "provider_ref": "render-provider",
            "model_id": frozen ? "render-model-v2" : "render-model", "parameters": ["temperature": 0.5, "context_limit": 262144, "max_output_tokens": 8192, "reasoning_effort": "high", "thinking": ["enabled": true]],
            "ordered_fallbacks": [["provider_ref": "opencode-go-paios", "model_id": "deepseek-v4.1-flash", "parameters": [:]]], "activation_boundary": "brain_idle"]
        let delegation: [String: Any] = ["id": "delegation", "profile": "owner", "provider_ref": "render-provider",
            "model_id": "render-model", "parameters": [:], "ordered_fallbacks": [], "activation_boundary": "brain_idle"]
        let call: [String: Any] = ["id": "call.qwen", "profile": "owner", "provider_ref": "dashscope-paios",
            "model_id": "render-voice", "parameters": ["voice": "voice-one"], "ordered_fallbacks": [], "activation_boundary": "brain_idle"]
        let credential: [String: Any] = ["credential_ref": "render-key", "version": 1, "configured": true, "last4": "1234", "test_status": "passed"]
        var group: [String: Any] = ["desired": frozen ? 2 : 1,
            "effective": status == "effective" && !frozen ? 1 : 0, "status": frozen ? "pending" : status]
        if status == "failed" { group["error"] = "示例激活失败" }
        var page: [String: Any] = ["environment_id": "render", "revision": frozen ? 2 : 1, "desired": frozen ? 2 : 1,
            "groups": ["brain": group],
            "call": ["provider_ref": "dashscope-paios", "provider_name": "DashScope", "model_id": "render-voice", "voice": "voice-one"],
            "usage": ["local_date": "2026-10-24", "attempts": 3, "known_cny": 11, "estimated_cny": 0.5,
                "unknown_attempts": 1, "foreign_currency_attempts": 0, "subscription_remaining": "套餐余量未知", "threshold_cny": 10,
                "owner_reserve_cny": 1, "pause_on_limit": true, "paused": status == "failed"],
            "items": offset == 0 ? providers.map { ["kind": "provider", "value": $0] } :
                [role, delegation, call].map { ["kind": "role", "value": $0] } + [["kind": "credential", "value": credential]],
            "next_offset": NSNull()]
        if offset == 0 { page["next_offset"] = 1 }
        if frozen { page["draft"] = ["draft_id": "render-draft", "action": "commit", "payload": ["providers": [], "roles": [role]]] }
        return page
    }
}
