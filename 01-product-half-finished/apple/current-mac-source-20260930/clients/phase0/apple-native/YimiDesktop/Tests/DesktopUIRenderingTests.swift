import AppKit
import CryptoKit
import DesktopKit
import ServiceManagement
import SwiftUI
import Vision
import XCTest

final class DesktopUIRenderingTests: XCTestCase {
    @MainActor
    func testLoginItemStartsByDefault() throws {
        let service = FakeLoginService()
        let defaults = try XCTUnwrap(FakeLoginDefaults(suiteName: UUID().uuidString))
        DesktopLoginItem(service: service, defaults: defaults).start()
        XCTAssertEqual(service.status, .enabled)
    }

    @MainActor
    func testLoginItemStaysOffAfterUserTurnsItOff() throws {
        let service = FakeLoginService()
        let defaults = try XCTUnwrap(FakeLoginDefaults(suiteName: UUID().uuidString))
        let firstLaunch = DesktopLoginItem(service: service, defaults: defaults)
        firstLaunch.start()
        firstLaunch.setEnabled(false)
        DesktopLoginItem(service: service, defaults: defaults).start()
        XCTAssertEqual(service.status, .notRegistered)
        XCTAssertEqual(service.registrations, 1)

        let failedService = FakeLoginService(); failedService.failure = true
        let failedDefaults = try XCTUnwrap(FakeLoginDefaults(suiteName: UUID().uuidString))
        let failedLaunch = DesktopLoginItem(service: failedService, defaults: failedDefaults)
        failedLaunch.start(); failedLaunch.setEnabled(false)
        DesktopLoginItem(service: failedService, defaults: failedDefaults).start()
        XCTAssertEqual(failedService.registrations, 1, "A failed initial registration can still be explicitly disabled")
    }

    @MainActor
    func testLoginItemFailureAppearsInSettings() throws {
        let service = FakeLoginService()
        service.failure = true
        let defaults = try XCTUnwrap(FakeLoginDefaults(suiteName: UUID().uuidString))
        let loginItem = DesktopLoginItem(service: service, defaults: defaults)
        loginItem.start()
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("login-ui-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let model = try DesktopAppModel(desktop: FakeDesktopControl(), storeURL: root, loginItem: loginItem)
        func renderedText() throws -> String {
            let data = try DesktopUIRenderer.png(DesktopSettingsView(model: model, renderingPane: .general),
                size: CGSize(width: 650, height: 520), scheme: .light)
            let image = try XCTUnwrap(NSBitmapImageRep(data: data)?.cgImage)
            let request = VNRecognizeTextRequest(); request.recognitionLanguages = ["zh-Hans", "en-US"]
            try VNImageRequestHandler(cgImage: image).perform([request])
            return (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined()
        }
        let failure = try renderedText()
        XCTAssertTrue(failure.contains("System rejected login item"), failure)
        service.status = .enabled; loginItem.refresh()
        XCTAssertFalse(try renderedText().contains("System rejected login item"))
    }

    @MainActor
    func testAndroidSettingsStatesRenderOffline() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("yimi-phone-ui-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let model = try DesktopAppModel(desktop: FakeDesktopControl(), storeURL: root.appendingPathComponent("state"))
        let secrets = RenderingPairingSecrets()
        let pairing = try DesktopPairingController(store: DesktopPairingStore(pairingStore: secrets, recipientStore: secrets))
        let configured = ProcessInfo.processInfo.environment["YIMI_ANDROID_UI_EXPORT_DIR"]
            ?? ProcessInfo.processInfo.environment["TEST_RUNNER_YIMI_ANDROID_UI_EXPORT_DIR"]
        let output = configured.map { URL(fileURLWithPath: $0) } ?? root.appendingPathComponent("renders")
        let windowsBefore = NSApp?.windows.count ?? 0
        for (name, state, enabled, error) in [
            ("stopped", AndroidHostStatus.State.stopped, true, nil as String?),
            ("not-installed", .notInstalled, false, nil),
            ("starting", .starting, true, nil),
            ("running", .running, true, nil),
            ("disabled", .stopped, false, nil),
            ("network-error", .stopped, true, "安卓手机还没联网：网络或代理尚未就绪。")
        ] {
            let files = try DesktopUIRenderer.export(model: model, pairing: pairing, directory: output,
                variant: name, screens: ["settings-设备", "settings-phone"],
                androidStatus: AndroidHostStatus(state: state, error: error), androidEnabled: enabled)
            XCTAssertEqual(files.count, 4)
            for file in files {
                let image = try XCTUnwrap(NSBitmapImageRep(data: Data(contentsOf: file)))
                XCTAssertGreaterThan(distinctSamples(image), 3, file.lastPathComponent)
            }
        }
        XCTAssertEqual(NSApp?.windows.count ?? 0, windowsBefore)
        XCTAssertEqual(secrets.keyRequests, 0)
        XCTAssertNil(model.androidHost)
        print("Android Settings headless export: " + output.path)
    }

    @MainActor
    func testApprovedV1ScreensRenderWithoutWindowsOrPermissions() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("yimi-ui-" + UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let model = try DesktopAppModel(desktop: FakeDesktopControl(), storeURL: root.appendingPathComponent("state"))
        let secrets = RenderingPairingSecrets()
        let controller = try DesktopPairingController(store: DesktopPairingStore(pairingStore: secrets, recipientStore: secrets))
        let attachment = root.appendingPathComponent("报价单.pdf")
        try Data("UI fixture".utf8).write(to: attachment)
        try await model.composer.attach([attachment], via: .drag)
        let deviceID = "01900000-0000-7000-8000-000000000001"
        let governance = RealtimeWireGovernance(purposeScopes: ["personal_assistant"], consentRecordRefs: [deviceID], policyDecisionRefs: [deviceID], purposeTokenRefs: [deviceID], capabilityGrantRefs: [deviceID])
        let artifact = RealtimeDevicePairing(schema: RealtimeDevicePairing.schema, origin: "https://example.test", deviceID: deviceID, userID: "01900000-0000-7000-8000-000000000002", token: "rendering-fixture-token-00000000", governance: governance, media: ["data", "audio"], pairedAt: "2026-10-15T00:00:00Z", deviceType: "mac", capabilities: ["display", "chat_ui", "desktop_tools", "microphone", "notifications"])
        let paired = try RealtimeDevicePairing.decode(JSONEncoder().encode(artifact))
        model.pairing = paired
        model.terminals = try JSONDecoder().decode([CentralTerminal].self, from: Data(#"[{"device_id":"01900000-0000-7000-8000-000000000001","device_class":"mac","label":"示例用户的 MacBook Pro","paired_at":"2026-10-15T00:00:00Z","connected":true,"self":true,"paused":false},{"device_id":"01900000-0000-7000-8000-000000000003","device_class":"iphone","label":"示例用户的 iPhone","paired_at":"2026-10-15T00:00:00Z","connected":true,"self":false},{"device_id":"01900000-0000-7000-8000-000000000004","device_class":"glasses","label":"眼镜","paired_at":"2026-10-15T00:00:00Z","connected":false,"self":false}]"#.utf8))
        model.connected = true; model.connectionLabel = "已连接 · 测试环境"
        model.timeline = [
            YimiItem(id: "owner", kind: .me, text: "把 9 月发票整理成表格。", date: Date(), attachments: [CentralTimelineAttachment(name: "发票.pdf", kind: "pdf", size: 4096)]),
            YimiItem(id: "reply", kind: .her, text: "整理好了，汇总表放在文稿 / 依米。", date: Date())
        ]
        let progress = try AssistantCentralTextWire.decode(Data(#"{"schema_version":"paios.central.text-envelope.v1","operation":"errand_progress","session_id":"ui-test","errands":[{"job_id":"job-012345abcdef","title":"整理 9 月发票","app":"desktop","state":"running","started_at":"2026-10-15T21:40:00.000Z","step":3,"max_steps":12}]}"#.utf8))
        model.errands = try (progress.fields.value("errands", as: [CentralBody].self) ?? []).map(CentralErrand.init)
        model.confirmations = [CentralPendingConfirmation(confirmation_id: "send", kind: "native_approval", text: "发给：联系人\n内容：你好\n要发送吗？", expires_in_ms: 240000, answer_on: "phone")]
        model.folders = [AuthorizedFolder(id: "/home/example/Downloads", label: "下载", write: true), AuthorizedFolder(id: "/home/example/Documents/依米", label: "文稿 / 依米", write: true)]
        let resultFile = root.appendingPathComponent("9 月发票汇总.xlsx")
        try Data("UI result fixture".utf8).write(to: resultFile)
        model.grants = await model.desktop.grants()
        model.auditEntries = [
            AuditEntry(id: "granted", at: Date().addingTimeInterval(-60), tool: "file_grant", toolClass: "grant", names: ["报价单.pdf"], count: 1, decision: "allowed", result: "ok", errorCode: nil, undo: .grant, undoneAt: nil, reveal: nil),
            AuditEntry(id: "saved", at: Date(), tool: "save_from_workshop", toolClass: "transfer", names: ["9 月发票汇总.xlsx"], count: 1, decision: "allowed", result: "ok", errorCode: nil, undo: .create, undoneAt: nil, reveal: resultFile),
            AuditEntry(id: "denied", at: Date().addingTimeInterval(-90), tool: "read_text_file", toolClass: "read", names: [".env"], count: 1, decision: "denied", result: "error", errorCode: "GUARD_SENSITIVE_PATH", undo: nil, undoneAt: nil, reveal: nil)
        ]
        let exportPath = ProcessInfo.processInfo.environment["YIMI_UI_EXPORT_DIR"] ?? ProcessInfo.processInfo.environment["TEST_RUNNER_YIMI_UI_EXPORT_DIR"]
        let output = exportPath.map { URL(fileURLWithPath: $0, isDirectory: true) } ?? root.appendingPathComponent("renders")
        print("Headless UI export: " + output.path)
        let windowsBefore = NSApp?.windows.count ?? 0
        var files = try DesktopUIRenderer.export(model: model, pairing: controller, directory: output)
        let variants: [(String, String, Set<PauseReason>, Bool)] = [
            ("offline", "正在重新连接", [], false),
            ("paused", "已连接 · 测试环境", [.manual], true),
            ("revoked", "这台电脑已解除配对", [], false)
        ]
        for (name, label, reasons, connected) in variants {
            model.connectionLabel = label; model.connected = connected
            model.pause = PauseState(reasons: reasons)
            if name == "revoked" { model.timeline = []; model.confirmations = []; model.errands = []; model.pairing = nil; model.terminals = [] }
            files += try DesktopUIRenderer.export(model: model, pairing: controller, directory: output, variant: name, screens: ["chat", "menu"])
        }
        model.pairing = paired; model.connected = true; model.connectionLabel = "已连接 · 测试环境"; model.listening = true
        files += try DesktopUIRenderer.export(model: model, pairing: controller, directory: output, variant: "ptt", screens: ["chat", "voice-hud"])
        model.listening = false; model.voiceFeedback = "已发给依米"
        files += try DesktopUIRenderer.export(model: model, pairing: controller, directory: output, variant: "ptt-ended", screens: ["voice-hud"])
        model.voiceFeedback = "没听清，再说一次"
        files += try DesktopUIRenderer.export(model: model, pairing: controller, directory: output, variant: "ptt-silence", screens: ["voice-hud"])
        let connectedScreens = ["chat", "menu", "unpair", "activity", "settings-通用", "settings-她的样子",
                                "settings-权限", "settings-文件夹", "settings-设备", "settings-模型与密钥", "settings-隐私", "settings-微信与隐私"]
            + (0..<4).map { "onboarding-\($0)" }
        let screenVariants = connectedScreens.map { "connected-" + $0 }
            + ["offline", "paused", "revoked"].flatMap { variant in ["chat", "menu"].map { variant + "-" + $0 } }
            + ["ptt-chat", "ptt-voice-hud", "ptt-ended-voice-hud", "ptt-silence-voice-hud"]
        let expectedFiles = screenVariants.flatMap { screen in ["light", "dark"].map { screen + "-" + $0 + ".png" } }
        XCTAssertEqual(files.count, 52)
        XCTAssertEqual(Set(files.map(\.lastPathComponent)), Set(expectedFiles))
        for file in files {
            let image = try XCTUnwrap(NSBitmapImageRep(data: Data(contentsOf: file)))
            XCTAssertGreaterThan(image.pixelsWide, 600); XCTAssertGreaterThan(image.pixelsHigh, 100)
            XCTAssertGreaterThan(distinctSamples(image), 3, "Blank content export: " + file.lastPathComponent)
            if file.lastPathComponent.hasPrefix("connected-chat") {
                XCTAssertGreaterThan(distinctSamples(image, middleOnly: true), 3, "Chat timeline was not rendered")
            }
        }
        XCTAssertEqual(NSApp?.windows.count ?? 0, windowsBefore)
        XCTAssertEqual(secrets.keyRequests, 0)

    }
    private func distinctSamples(_ image: NSBitmapImageRep, middleOnly: Bool = false) -> Int {
        var colors = Set<UInt32>()
        let lower = middleOnly ? image.pixelsHigh / 4 : 0
        let upper = middleOnly ? image.pixelsHigh * 2 / 3 : image.pixelsHigh
        for y in stride(from: lower, to: upper, by: max(1, image.pixelsHigh / 90)) {
            for x in stride(from: 0, to: image.pixelsWide, by: max(1, image.pixelsWide / 90)) {
                if let color = image.colorAt(x: x, y: y)?.usingColorSpace(.deviceRGB) {
                    colors.insert(UInt32(color.redComponent * 255) << 16 | UInt32(color.greenComponent * 255) << 8 | UInt32(color.blueComponent * 255))
                }
            }
        }
        return colors.count
    }
}

private final class FakeLoginService: DesktopLoginService {
    var status = SMAppService.Status.notRegistered
    var registrations = 0
    var failure = false
    func register() throws {
        registrations += 1
        if failure { throw LoginFailure() }
        status = .enabled
    }
    func unregister() throws { status = .notRegistered }
    private struct LoginFailure: LocalizedError { var errorDescription: String? { "System rejected login item" } }
}

private final class FakeLoginDefaults: UserDefaults {
    private var values: [String: Any] = [:]
    override func object(forKey key: String) -> Any? { values[key] }
    override func set(_ value: Any?, forKey key: String) { values[key] = value }
}

private final class RenderingPairingSecrets: DesktopPairingPersisting, DesktopRecipientKeyPersisting, @unchecked Sendable {
    private(set) var keyRequests = 0
    func loadPairingData() throws -> Data? { nil }
    func replacePairingData(_ data: Data) throws { }
    func replacePairingData(_ data: Data, ifCurrent expected: Data) throws -> Bool { false }
    func removePairing() throws { }
    func loadOrCreateRecipientPrivateKey() throws -> Curve25519.KeyAgreement.PrivateKey {
        keyRequests += 1; throw CocoaError(.featureUnsupported)
    }
    func removeRecipientPrivateKey() throws { }
}


extension DesktopUIRenderingTests {
    @MainActor
    func testCallTimelineAndPhoneWidthSectionsRenderWithoutWindows() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("call-timeline-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let model = try DesktopAppModel(desktop: FakeDesktopControl(), storeURL: root)
        model.connected = true; model.connectionLabel = "已连接 · 测试环境"
        let date = Date(timeIntervalSince1970: 1793167320)
        let texts = ["周六天气怎么样？", "周六晴，最高 24 度，适合爬山。", "山脚有什么好吃的？", "登山口附近有家面馆。", "几点出发合适？", "建议早上九点前出发。", "把路线整理一下。", "南山步道大约两小时。", "那就走南山。", "好，轻松一点。", "顺便带上水。", "记好了，祝你玩得开心。"]
        let lines = texts.enumerated().map { index, text in
            YimiItem(id: "call-line-\(index)", kind: index.isMultiple(of: 2) ? .me : .her, text: text,
                date: date.addingTimeInterval(Double(index) * 20), via: "call", callID: "render-call",
                turn: index / 2, role: index.isMultiple(of: 2) ? "user" : "assistant", seq: index + 1, sourceClass: "iphone")
        }
        var history = lines
        history.insert(YimiItem(id: "typed-middle", kind: .me, text: "把南山步道的地图发给我。",
            date: date.addingTimeInterval(30), via: "text", sourceClass: "iphone"), at: 2)
        history += [YimiItem(id: "render-end", kind: .her, text: "通话结束", date: date.addingTimeInterval(252),
            via: "call", callID: "render-call", sourceClass: "iphone", callDuration: 252000),
            YimiItem(id: "render-ambient", kind: .me, text: "明天会下雨吗？", date: date.addingTimeInterval(300), via: "ambient", sourceClass: "glasses"),
            YimiItem(id: "render-result", kind: .her, text: "路线已整理好。", date: date.addingTimeInterval(360), via: "errand")]
        model.timeline = history
        let sections = model.chatEntries.compactMap { entry -> YimiCallSection? in
            if case .call(let section) = entry { return section }; return nil
        }
        guard sections.count == 2 else { return XCTFail("Expected two call sections around typed text, got \(sections.count)") }
        XCTAssertTrue(sections[1].resumed)
        XCTAssertEqual(sections[1].foldedCount, 4)
        XCTAssertTrue(model.chatEntries.contains { if case .message(let item) = $0 { return item.id == "typed-middle" }; return false })
        let windows = NSApp?.windows.count ?? 0
        let directory = ProcessInfo.processInfo.environment["YIMI_CALL_UI_EXPORT_DIR"]
            ?? ProcessInfo.processInfo.environment["TEST_RUNNER_YIMI_CALL_UI_EXPORT_DIR"]
        let output = directory.map { URL(fileURLWithPath: $0) } ?? root.appendingPathComponent("renders")
        try FileManager.default.createDirectory(at: output, withIntermediateDirectories: true)
        for scheme in [ColorScheme.light, .dark] {
            let suffix = scheme == .light ? "light" : "dark"
            try callSnapshot(DesktopChatView(model: model), size: CGSize(width: 800, height: 1400), scheme: scheme,
                file: output.appendingPathComponent("mac-call-" + suffix + ".png"))
            let phone = VStack(spacing: 0) {
                YimiCallSectionHeader(section: sections[1], localDevice: "iphone")
                YimiCallSectionBody(section: sections[1], expanded: .constant(false)) { Text($0.text).font(.system(size: 16)) }
            }.padding(14).background(Yimi.paper)
            try callSnapshot(phone, size: CGSize(width: 390, height: 650), scheme: scheme,
                file: output.appendingPathComponent("phone-section-" + suffix + ".png"))
        }
        XCTAssertEqual(NSApp?.windows.count ?? 0, windows)
    }

    @MainActor
    private func callSnapshot<V: View>(_ view: V, size: CGSize, scheme: ColorScheme, file: URL) throws {
        let renderer = ImageRenderer(content: view.frame(width: size.width, height: size.height, alignment: .topLeading)
            .background(Yimi.paper).environment(\.colorScheme, scheme).environment(\.desktopRendering, true))
        renderer.scale = 1
        let image = try XCTUnwrap(renderer.nsImage)
        let bitmap = try XCTUnwrap(NSBitmapImageRep(data: try XCTUnwrap(image.tiffRepresentation)))
        XCTAssertEqual(bitmap.pixelsWide, Int(size.width)); XCTAssertEqual(bitmap.pixelsHigh, Int(size.height))
        var colors = Set<String>()
        for x in stride(from: 0, to: bitmap.pixelsWide, by: 11) {
            for y in stride(from: 0, to: bitmap.pixelsHigh, by: 13) { if let color = bitmap.colorAt(x: x, y: y) { colors.insert(color.description) } }
        }
        XCTAssertGreaterThan(colors.count, 3, "Call section must render content")
        try XCTUnwrap(bitmap.representation(using: .png, properties: [:])).write(to: file)
    }
}


extension DesktopUIRenderingTests {
    /// The e2e harness reads the final marker from the message identifier suffix; a reply the server timeline holds is final.
    func testReplyIsFinalOnceTheServerTimelineHoldsIt() {
        var item = YimiItem(id: "her-run1", kind: .her, text: "好", date: Date())
        XCTAssertFalse(item.isFinalReply(consumer: nil))
        item.seq = 7
        XCTAssertTrue(item.isFinalReply(consumer: nil))
    }

    /// The server splits a long reply into her-X, her-X/2, ...; the live reply then must not put the whole text back into her-X.
    func testServerHeldReplyKeepsItsSplitTextAndStillCountsAsShown() {
        var item = YimiItem(id: "her-run1", kind: .her, text: "第一段", date: Date())
        item.followLiveReply(text: "第一段第二段", privacy: nil)
        XCTAssertEqual(item.text, "第一段第二段", "before the server holds it, the row follows the live reply")
        XCTAssertTrue(item.showsFinalReply("第一段第二段"))
        item.seq = 7; item.text = "第一段"
        item.followLiveReply(text: "第一段第二段", privacy: nil)
        XCTAssertEqual(item.text, "第一段")
        XCTAssertTrue(item.showsFinalReply("第一段第二段"), "the server's first part acknowledges the live reply")
    }

    @MainActor
    func testSourceLabelRendersChineseAndDeviceNameInTheActualMacBubble() throws {
        let item = YimiItem(id: "source-render", kind: .me, text: "测试语音消息", date: Date(timeIntervalSince1970: 1793167320),
            via: "ambient", sourceClass: "glasses")
        let renderer = ImageRenderer(content: DesktopMessageRow(item: item).padding(20)
            .frame(width: 600, height: 150).background(Yimi.paper).environment(\.colorScheme, .light))
        renderer.scale = 2
        let image = try XCTUnwrap(renderer.cgImage)
        let env = ProcessInfo.processInfo.environment
        if let path = env["YIMI_CALL_UI_EXPORT_DIR"] ?? env["TEST_RUNNER_YIMI_CALL_UI_EXPORT_DIR"] {
            let directory = URL(fileURLWithPath: path)
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            let prefix = env["YIMI_CALL_UI_EXPORT_PREFIX"] ?? env["TEST_RUNNER_YIMI_CALL_UI_EXPORT_PREFIX"] ?? "call"
            let bitmap = NSBitmapImageRep(cgImage: image)
            try XCTUnwrap(bitmap.representation(using: .png, properties: [:])).write(to: directory.appendingPathComponent(prefix + "-source-label.png"))
        }
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.recognitionLanguages = ["zh-Hans", "en-US"]
        try VNImageRequestHandler(cgImage: image).perform([request])
        let text = (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined()
            .filter { !$0.isWhitespace }
        XCTAssertTrue(text.contains("随身模式"), "The actual bubble must show the Chinese source label: " + text)
        XCTAssertTrue(text.contains("眼镜"), "The actual bubble must show the other device name: " + text)
        XCTAssertFalse(text.contains("ambient"))
    }
}
