import AppKit
import CryptoKit
import Foundation
import SwiftUI
import XCTest

@MainActor final class DesktopActivityTests: XCTestCase {
    func testBackgroundWindowURLDoesNotActivate() throws {
        let delegate = DesktopApplicationDelegate()
        var windows: [String] = []
        var activations = 0
        delegate.openWindow = { windows.append($0) }
        delegate.activate = { activations += 1 }
        XCTAssertTrue(delegate.openWindowURL(try XCTUnwrap(URL(string: "yimi-desktop://open/chat"))))
        XCTAssertEqual(windows, ["chat"])
        XCTAssertEqual(activations, 0)
        delegate.open("chat")
        XCTAssertEqual(activations, 1)
    }
    private func model() throws -> (DesktopAppModel, URL) {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        return (try DesktopAppModel(desktop: FakeDesktopControl(), storeURL: folder), folder)
    }
    private func fixture(_ name: String) throws -> [String: Any] {
        let apple = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let path = apple.appendingPathComponent("PersonalAIOSPhase0/OpenSource/apple-health-exporter/app/Tests/Fixtures/activity-update.fixtures.json")
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: path)) as? [String: Any])
        let fixtures = try XCTUnwrap(object["fixtures"] as? [String: [String: Any]])
        var fields = try XCTUnwrap(fixtures[name == "measured_progress" ? "single_running" : name])
        if name == "measured_progress" {
            var card = try XCTUnwrap(fields["card"] as? [String: Any])
            var items = try XCTUnwrap(card["items"] as? [[String: Any]])
            card["progress"] = ["version": 1, "value": 4, "total": 10]
            items[0]["progress"] = ["version": 1, "value": 2, "total": 10]
            card["items"] = items
            fields["card"] = card
        }
        return fields
    }
    private func consumer(session: String = "session-fixture-1") throws -> AssistantCentralTextConsumer {
        var consumer = AssistantCentralTextConsumer()
        try consumer.reset(binding: CentralTransportBinding(sessionID: session, deviceID: "mac-test", connectionEpoch: "1",
            expectedGatewayIdentity: "gateway", maxPacketBytes: 12288))
        return consumer
    }
    private func accept(_ name: String, into consumer: inout AssistantCentralTextConsumer) throws {
        let bytes = try JSONSerialization.data(withJSONObject: fixture(name))
        try consumer.accept(AssistantCentralTextWire.decode(bytes))
    }
    private func collapsed(_ model: DesktopAppModel) throws -> Bool {
        let entry = try XCTUnwrap(model.chatEntries.first { if case .activity = $0 { return true }; return false })
        guard case .activity(_, let collapsed) = entry else { throw CentralTextError.invalidPacket }
        return collapsed
    }
    func testRevisionReplacementAndExactReplyAnchoring() async throws {
        let (model, folder) = try model(); defer { try? FileManager.default.removeItem(at: folder) }
        let date = Date()
        let owner = YimiItem(id: "me-input", kind: .me, text: "打开云手机", date: date,
            submissionProcessedID: "processed-fixture-1")
        let other = YimiItem(id: "her-other-input", kind: .her, text: "另一件事完成了", date: date.addingTimeInterval(1))
        var state = try consumer()
        try accept("single_running", into: &state); await model.accept(state)
        model.timeline = [owner, other]
        XCTAssertEqual(model.chatEntries.map(\.id), ["message-me-input", "activity-a:fixture-single", "message-her-other-input"])
        try accept("single_slow", into: &state); await model.accept(state)
        try accept("single_running", into: &state); await model.accept(state)
        XCTAssertEqual(model.activities.count, 1)
        XCTAssertEqual(model.activities.first?.card.revision, 4)
        try accept("succeeded", into: &state); await model.accept(state)
        model.timeline = [owner, other]
        XCTAssertFalse(try collapsed(model), "an unrelated reply cannot collapse this card")
        model.timeline.append(YimiItem(id: "her-processed-fixture-1", kind: .her, text: "云手机已打开", date: date.addingTimeInterval(2)))
        XCTAssertTrue(try collapsed(model))
        XCTAssertEqual(model.chatEntries.map(\.id).suffix(2), ["message-her-processed-fixture-1", "activity-a:fixture-single"])
        model.beginCentralSession()
        XCTAssertTrue(model.activities.isEmpty)
        XCTAssertFalse(model.chatEntries.contains { if case .activity = $0 { return true }; return false })
    }
    func testPartialAndFailedCardsRemainExpandedAndSessionReplacementClears() async throws {
        let (model, folder) = try model(); defer { try? FileManager.default.removeItem(at: folder) }
        var state = try consumer(session: "session-fixture-2")
        try accept("parallel_six", into: &state); await model.accept(state)
        try accept("partial_done", into: &state); await model.accept(state)
        model.timeline = [YimiItem(id: "her-processed-fixture-2", kind: .her, text: "五件完成", date: Date())]
        XCTAssertFalse(try collapsed(model))
        XCTAssertEqual(model.activities.first?.card.items.count, 6)
        state = try consumer()
        try accept("failed_timeout", into: &state)
        model.beginCentralSession(); await model.accept(state)
        XCTAssertEqual(model.activities.count, 1)
        XCTAssertEqual(model.activities.first?.card.failure_reason, "超时，结果未知")
        XCTAssertFalse(try collapsed(model))
        try state.reset(binding: CentralTransportBinding(sessionID: "new-session", deviceID: "mac-test", connectionEpoch: "2",
            expectedGatewayIdentity: "gateway", maxPacketBytes: 12288))
        await model.accept(state)
        XCTAssertTrue(model.activities.isEmpty)
    }
    func testDesktopConsumesExplicitProgressAndKeepsUnmeasuredWorkIndeterminate() async throws {
        let (model, folder) = try model(); defer { try? FileManager.default.removeItem(at: folder) }
        var state = try consumer()
        let fields = try fixture("measured_progress")
        try state.accept(AssistantCentralTextWire.decode(JSONSerialization.data(withJSONObject: fields)))
        await model.accept(state)
        let measured = try XCTUnwrap(model.activities.first)
        XCTAssertEqual(measured.card.progress?.value, 4)
        XCTAssertEqual(measured.card.items.first?.progress?.value, 2)
        XCTAssertTrue(measured.accessibilityLabel(at: measured.arrivedAt).contains("进度 40%"))
        XCTAssertFalse(measured.pill.contains("件在办"))
        try accept("single_slow", into: &state); await model.accept(state)
        let unmeasured = try XCTUnwrap(model.activities.first)
        XCTAssertNil(unmeasured.card.progress, "Replacing a snapshot clears old measured progress")
        XCTAssertNil(unmeasured.card.items.first?.progress)
        XCTAssertFalse(unmeasured.accessibilityLabel(at: unmeasured.arrivedAt).contains("进度 "))
        XCTAssertTrue(unmeasured.accessibilityLabel(at: unmeasured.arrivedAt).contains("用时"))
    }
    func testOffscreenActivityScreenshots() async throws {
        let environment = ProcessInfo.processInfo.environment
        guard let path = environment["ACTIVITY_SCREENSHOT_DIR"] ?? environment["TEST_RUNNER_ACTIVITY_SCREENSHOT_DIR"] else {
            throw XCTSkip("Set ACTIVITY_SCREENSHOT_DIR to export native offscreen activity snapshots")
        }
        let (model, folder) = try model(); defer { try? FileManager.default.removeItem(at: folder) }
        let secrets = ActivityRenderingSecrets()
        let controller = try DesktopPairingController(store: DesktopPairingStore(pairingStore: secrets, recipientStore: secrets))
        let output = URL(fileURLWithPath: path, isDirectory: true)
        let windowsBefore = NSApp?.windows.count ?? 0
        let fixtures = ["measured_progress", "single_running", "single_slow", "parallel_six", "failed_timeout", "partial_done", "succeeded"]
        var files: [URL] = []
        model.connected = true; model.connectionLabel = "已连接 · 测试环境"
        for name in fixtures {
            let fields = try fixture(name)
            let processedID = try XCTUnwrap(fields["processed_event_id"] as? String)
            let sessionID = try XCTUnwrap(fields["session_id"] as? String)
            var state = try consumer(session: sessionID)
            try accept(name, into: &state)
            model.beginCentralSession(); await model.accept(state)
            let date = Date(timeIntervalSince1970: 1_792_425_600)
            let owner = YimiItem(id: "me-snapshot-input", kind: .me, text: name == "parallel_six" || name == "partial_done"
                ? "打开云手机，顺便把这几件事一起办。" : "依米，帮我打开云手机。", date: date,
                submissionProcessedID: processedID)
            model.timeline = [owner]
            for (widthName, width) in [("narrow", 440.0), ("wide", 760.0)] {
                files += try DesktopUIRenderer.export(model: model, pairing: controller, directory: output,
                    variant: "native-offscreen-\(name)-\(widthName)", screens: ["chat"], chatSize: CGSize(width: width, height: 1100))
            }
            if name == "succeeded" {
                model.timeline.append(YimiItem(id: "her-" + processedID, kind: .her, text: "云手机已打开。", date: date.addingTimeInterval(1)))
                XCTAssertTrue(try collapsed(model))
                for (widthName, width) in [("narrow", 440.0), ("wide", 760.0)] {
                    files += try DesktopUIRenderer.export(model: model, pairing: controller, directory: output,
                        variant: "native-offscreen-succeeded-with-reply-\(widthName)", screens: ["chat"], chatSize: CGSize(width: width, height: 660))
                }
            }
        }
        // Shared native component at phone width; this is a macOS renderer, not an iPhone runtime.
        func savePhone(_ name: String, _ activity: ActivityPresentation, collapsed: Bool = false,
                       expanded: Bool = false, size: DynamicTypeSize = .large) throws {
            for scheme in [ColorScheme.light, .dark] {
                let suffix = scheme == .light ? "light" : "dark"
                let content = YimiActivityCard(activity: activity, collapsed: collapsed, wide: expanded)
                    .padding(16).frame(width: 330).background(Yimi.paper)
                    .environment(\.colorScheme, scheme).environment(\.dynamicTypeSize, size)
                let data = try DesktopUIRenderer.png(content, scheme: scheme)
                let url = output.appendingPathComponent("shared-native-phone-width-\(name)-\(suffix).png")
                try data.write(to: url)
            }
        }
        for name in fixtures {
            let bytes = try JSONSerialization.data(withJSONObject: fixture(name))
            let update = try JSONDecoder().decode(CentralActivityUpdate.self, from: bytes)
            let activity = ActivityPresentation(update: update, arrivedAt: Date())
            try savePhone(name, activity)
            if name == "succeeded" { try savePhone("succeeded-collapsed", activity, collapsed: true) }
            if name == "parallel_six" {
                try savePhone("parallel-six-expanded-accessibility3", activity, expanded: true, size: .accessibility3)
            }
        }
        XCTAssertEqual(files.count, 32)
        for file in files {
            let image = try XCTUnwrap(NSBitmapImageRep(data: Data(contentsOf: file)))
            XCTAssertGreaterThan(image.pixelsWide, 800)
            XCTAssertGreaterThan(image.pixelsHigh, 1200)
        }
        XCTAssertEqual(NSApp?.windows.count ?? 0, windowsBefore)
        XCTAssertEqual(secrets.keyRequests, 0)
        print("Native offscreen NSHostingView snapshots (not simulator): 32 Mac chat + 18 shared phone-width PNGs at \(output.path)")
    }

}


private final class ActivityRenderingSecrets: DesktopPairingPersisting, DesktopRecipientKeyPersisting, @unchecked Sendable {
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

extension DesktopActivityTests {
    func testActivityAnchoredInsideFoldedCallFollowsItsSection() async throws {
        let (model, folder) = try model(); defer { try? FileManager.default.removeItem(at: folder) }
        var state = try consumer()
        try accept("single_running", into: &state); await model.accept(state)
        let date = Date()
        model.timeline = (0..<12).map { index in
            YimiItem(id: "turn-\(index)", kind: .me, text: "fixture", date: date, via: "call", callID: "folded",
                turn: index, role: "user", submissionProcessedID: index == 4 ? "processed-fixture-1" : nil)
        }
        model.timeline.append(YimiItem(id: "typed-after", kind: .me, text: "typed", date: date.addingTimeInterval(1), via: "text"))
        XCTAssertEqual(model.chatEntries.map(\.id), ["call-folded", "activity-a:fixture-single", "message-typed-after"])
        guard case .call(let section) = model.chatEntries[0] else { return XCTFail("Expected shared call section") }
        XCTAssertFalse(section.displayedLines(expanded: false).contains { $0.id == "turn-4" })
    }
}


extension DesktopActivityTests {
    func testCallSectionsKeepServerOrderAcrossTypedTextDespiteEqualOrEarlierDates() throws {
        let (model, folder) = try model(); defer { try? FileManager.default.removeItem(at: folder) }
        let date = Date(timeIntervalSince1970: 1000)
        for answerDate in [date, date.addingTimeInterval(-1)] {
            model.timeline = [
                YimiItem(id: "user", kind: .me, text: "call", date: date, via: "call", callID: "ordered", turn: 0, role: "user", seq: 1),
                YimiItem(id: "typed", kind: .me, text: "typed", date: date, via: "text", seq: 2),
                YimiItem(id: "main", kind: .her, text: "reply", date: answerDate, via: "call", callID: "ordered", turn: 0, role: "main_agent", seq: 3)]
            XCTAssertEqual(model.chatEntries.map(\.id), ["call-ordered", "message-typed", "call-ordered/section-0-main_agent"])
        }
    }

    func testDockMenuIncludesVoiceConfirmationsAndDelegateSyncsAppActiveAndVoicePanel() async throws {
        let (model, folder) = try model(); defer { try? FileManager.default.trashItem(at: folder, resultingItemURL: nil) }
        let delegate = DesktopApplicationDelegate()
        delegate.bind(model)

        var state = try consumer()
        let confirmationID = String(repeating: "d", count: 64)
        try state.accept(AssistantCentralTextWire.decode(JSONSerialization.data(withJSONObject: [
            "schema_version": "paios.central.text-envelope.v1",
            "session_id": "session-fixture-1",
            "operation": "voice_confirmations",
            "confirmations": [[
                "confirmation_id": confirmationID,
                "event_id": "d:" + String(repeating: "e", count: 64),
                "expires_in_ms": 60000,
                "kind": "native_approval",
                "purpose": "send",
                "text": "首次发给小王"
            ]]
        ])))
        await model.accept(state)
        model.confirmations = [CentralPendingConfirmation(confirmation_id: "remote-confirm", kind: "native_approval",
            text: "手机上的付款确认", expires_in_ms: 60000, answer_on: "phone")]

        let dockMenu = try XCTUnwrap(delegate.applicationDockMenu(NSApplication.shared))
        let confirmItem = try XCTUnwrap(dockMenu.items.first { $0.title.hasPrefix("等你确认") })
        XCTAssertEqual(confirmItem.title, "等你确认（2）")
        let submenuTitles = confirmItem.submenu?.items.map(\.title) ?? []
        XCTAssertTrue(submenuTitles.contains("首次发给小王"))
        XCTAssertTrue(submenuTitles.contains("手机上的付款确认"))

        await model.setAppActive(true)
        XCTAssertTrue(model.appActive)
        delegate.applicationDidResignActive(Notification(name: NSApplication.didResignActiveNotification))
        for _ in 0..<100 where model.appActive { try await Task.sleep(for: .milliseconds(5)) }
        XCTAssertFalse(model.appActive)

        // DesktopVoicePanel registers .voiceCancel once in init, crosses the 250 ms recording threshold without re-registering,
        // and closes the quick-input panel on didResignKeyNotification.
        var cancelRegistrations = 0
        model.connected = true
        let voicePanel = DesktopVoicePanel(model: model) { _ in cancelRegistrations += 1 }
        XCTAssertEqual(cancelRegistrations, 1)
        voicePanel.keyDown()
        try await Task.sleep(for: .milliseconds(280))
        voicePanel.keyUp()
        voicePanel.close()
        XCTAssertEqual(cancelRegistrations, 1)
        voicePanel.keyDown()
        voicePanel.keyUp()
        XCTAssertEqual(cancelRegistrations, 1)
        let activePanel = try XCTUnwrap(voicePanel.activePanel)
        NotificationCenter.default.post(name: NSWindow.didResignKeyNotification, object: activePanel)
        for _ in 0..<100 where voicePanel.activePanel != nil { try await Task.sleep(for: .milliseconds(5)) }
        XCTAssertNil(voicePanel.activePanel)
        voicePanel.close()
    }

    func testBackgroundHoldToTalkCapturesVoiceWithoutResumingPendingOrIncomingCameraCapture() async throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.trashItem(at: folder, resultingItemURL: nil) }

        let permissions = ActivityAuthorizedPermissions()
        let model = try DesktopAppModel(desktop: FakeDesktopControl(), storeURL: folder,
                                        hostSideServicesEnabled: false, mediaPermissions: permissions)
        let room = BackgroundVoiceAndCameraRoom()
        let realtime = LiveKitSessionAdapter(roomOperator: room)
        let coordinator = AssistantSessionCoordinator(
            bootstrapProvider: ActivityVoiceBootstrap(),
            realtime: realtime,
            mediaPermissions: permissions,
            locationService: DesktopLocationProvider(),
            receipts: AppleReceiptStore(),
            contactsSync: AssistantContactsSync(source: permissions),
            ownerDataPairing: { nil },
            localWakeCapture: ({}, {}),
            voiceSendConfirmationWait: 1,
            voiceTurnSleep: { _ in try await Task.sleep(for: .milliseconds(5)) },
            careIdentity: { nil }
        )
        model.session = coordinator
        model.sessionRealtime = realtime
        await coordinator.setObserver { snapshot in Task { @MainActor in await model.accept(snapshot) } }
        await coordinator.setCentralTextObserver { consumer in Task { @MainActor in await model.accept(consumer) } }
        try await coordinator.start(AssistantStartIntent(userInitiated: true))
        for _ in 0..<200 where !model.connected { try await Task.sleep(for: .milliseconds(5)) }
        XCTAssertTrue(model.connected)

        await model.setAppActive(false)
        XCTAssertFalse(model.appActive)

        // 1. A camera_capture_once arriving while inactive fails with CAMERA_APP_INACTIVE and remains pending until foreground.
        let pendingFrameID = "01900000-0000-7000-8000-000000000011"
        let duringPTTFrameID = "01900000-0000-7000-8000-000000000012"
        let deadlineMs = Int64(Date().addingTimeInterval(60).timeIntervalSince1970 * 1000)
        try await room.emitCentral(["operation": "camera_capture_once", "frame_id": pendingFrameID,
                                    "camera": "front", "expires_at_ms": deadlineMs])
        for _ in 0..<200 {
            if (await room.operations()).contains("camera_capture_failed") { break }
            try await Task.sleep(for: .milliseconds(5))
        }
        let initialCaptures = await room.capturedFrames
        let initialSnapshot = await coordinator.presentationSnapshot()
        XCTAssertTrue(initialCaptures.isEmpty)
        XCTAssertFalse(initialSnapshot.cameraRequestVisible)

        // 2. Background ⌥ Space hold-to-talk acquires microphone & sends speech WITHOUT promoting coordinator.setAppActive(true).
        await model.holdStart()
        XCTAssertTrue(model.listening)
        let micAfterHoldStart = await room.microphoneChanges
        XCTAssertEqual(micAfterHoldStart, [true])
        let rawOpID = await room.lastVoiceOpenOperationID()
        let opID = try XCTUnwrap(rawOpID)

        // Even another camera_capture_once during active background hold-to-talk must NOT capture a frame.
        try await room.emitCentral(["operation": "camera_capture_once", "frame_id": duringPTTFrameID,
                                    "camera": "front", "expires_at_ms": deadlineMs])
        let midHoldCaptures = await room.capturedFrames
        let midHoldSnapshot = await coordinator.presentationSnapshot()
        XCTAssertTrue(midHoldCaptures.isEmpty, "Background hold-to-talk must never bypass the camera privacy gate")
        XCTAssertFalse(midHoldSnapshot.cameraRequestVisible)

        let digest = String(repeating: "a", count: 64)
        try await room.emitCentral(["operation": "voice_status", "operation_id": opID, "source_status": "recording"])
        let ending = Task { await model.holdEnd() }
        for _ in 0..<200 {
            if (await room.operations()).contains("voice_commit") { break }
            try await Task.sleep(for: .milliseconds(5))
        }
        try await room.emitCentral(["operation": "voice_status", "operation_id": opID,
                                    "source_status": "pending", "event_id": "bg-voice-event"])
        try await room.emitCentral(["operation": "voice_status", "operation_id": opID, "source_status": "candidates",
                                    "candidates": [["candidate_ref": "voice-candidate:bg", "candidate_revision": digest,
                                                    "window_ref": "voice-window:bg", "selected_input_sha256": digest,
                                                    "authorization": "unknown", "kind": "transcript",
                                                    "transcript": "后台按住说话", "transcript_sha256": digest]]])
        await ending.value
        for _ in 0..<200 {
            if (await room.operations()).contains("voice_send") { break }
            try await Task.sleep(for: .milliseconds(5))
        }
        let micAfterHoldEnd = await room.microphoneChanges
        let afterHoldCaptures = await room.capturedFrames
        XCTAssertEqual(micAfterHoldEnd, [true, false])
        XCTAssertTrue(afterHoldCaptures.isEmpty)
        XCTAssertEqual(model.timeline.last?.text, "后台按住说话")

        // 3. Real foreground activation still resumes the pending camera request, proving the camera transport was live.
        await model.setAppActive(true)
        for _ in 0..<200 {
            if !(await room.capturedFrames).isEmpty { break }
            try await Task.sleep(for: .milliseconds(5))
        }
        let foregroundCaptures = await room.capturedFrames
        XCTAssertEqual(foregroundCaptures, [pendingFrameID])
        await coordinator.endCameraRequest()
        _ = await coordinator.stop()
    }
}

private struct ActivityAuthorizedPermissions: MediaPermissionProviding, AssistantContactsReading {
    func requestAccess() async throws { throw AssistantContactsFailure.permission }
    func snapshot() async throws -> AssistantContactsSnapshot { throw AssistantContactsFailure.permission }
    func snapshot() async -> AssistantMediaPermissionSnapshot {
        AssistantMediaPermissionSnapshot(camera: .authorized, microphone: .authorized)
    }
    func authorize(source: AssistantMediaSource, userInitiated: Bool) async throws -> AssistantPermissionStatus {
        .authorized
    }
}

private actor ActivityVoiceBootstrap: AssistantBootstrapProviding {
    func bootstrap(for intent: AssistantStartIntent) async throws -> AssistantConnectionDetails {
        AssistantConnectionDetails(serverURL: URL(string: "wss://example.test")!, roomName: "room", participantToken: "fixture",
            capabilities: AssistantMediaCapabilities(publishableSources: [.microphone, .camera], canPublishData: true))
    }
    func centralTransportBinding() async throws -> CentralTransportBinding? {
        CentralTransportBinding(sessionID: "bg-voice-session", deviceID: "mac", connectionEpoch: "1",
            expectedGatewayIdentity: "gateway", maxPacketBytes: 12_288, deviceClass: "mac")
    }
    func stop(_ context: AssistantStopContext) async throws -> AssistantRemoteStopResult {
        AssistantRemoteStopResult(confirmed: true, opaqueReference: nil)
    }
}

private actor BackgroundVoiceAndCameraRoom: LiveKitRoomOperating, AssistantCameraRequestTransport {
    private var events: (@Sendable (AssistantRealtimeEvent) -> Void)?
    private(set) var microphoneChanges: [Bool] = []
    private(set) var capturedFrames: [String] = []
    private var packets: [[String: Any]] = []

    func connect(_ request: AssistantRealtimeConnectRequest, attemptID: UInt64,
                 events: @escaping @Sendable (AssistantRealtimeEvent) -> Void) async throws {
        self.events = events
        let ready = try JSONSerialization.data(withJSONObject: [
            "schema_version": AssistantCentralTextWire.schema,
            "session_id": request.centralBinding!.sessionID,
            "operation": "ready"
        ])
        events(.centralText(try AssistantCentralTextWire.decode(ready)))
        events(.connected)
        events(.encryptionActive)
    }
    func emitCentral(_ fields: [String: Any]) throws {
        var payload = fields
        payload["schema_version"] = AssistantCentralTextWire.schema
        payload["session_id"] = "bg-voice-session"
        let bytes = try JSONSerialization.data(withJSONObject: payload)
        events?(.centralText(try AssistantCentralTextWire.decode(bytes)))
    }
    func setMedia(source: AssistantMediaSource, enabled: Bool, userInitiated: Bool, keepPublished: Bool, attemptID: UInt64) async throws {
        if source == .microphone { microphoneChanges.append(enabled) }
    }
    func captureRequestedFrame(frameID: String, camera: String) async throws {
        capturedFrames.append(frameID)
    }
    func currentDataBinding(attemptID: UInt64) async throws -> AssistantLiveKitDataBinding { throw LiveKitSessionError.notConnected }
    func publishData(_ data: Data, binding: AssistantLiveKitDataBinding, attemptID: UInt64) async throws {}
    func publishTextData(_ data: Data, binding: CentralTransportBinding?, attemptID: UInt64) async throws {
        if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] { packets.append(obj) }
    }
    func operations() -> [String] { packets.compactMap { $0["operation"] as? String } }
    func lastVoiceOpenOperationID() -> String? {
        packets.last { $0["operation"] as? String == "voice_open" }?["operation_id"] as? String
    }
    func stop(attemptID: UInt64) async { events = nil }
}
