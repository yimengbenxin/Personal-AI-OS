import AppKit
import DesktopKit
import SwiftUI
import Vision
import XCTest

/// Live windows must settle: an idle view graph uses no main-thread CPU.
@MainActor final class DesktopChatLayoutTests: XCTestCase {
    private func text(_ count: Int, paragraphs: Int) -> String {
        let sentence = "依米把这件事拆成几步说明，每一步都写清楚要做什么、为什么这样做，以及做完以后你会看到什么结果。"
        let paragraph = String(repeating: sentence, count: max(1, count / max(1, paragraphs) / sentence.count + 1))
        return String(Array(repeating: paragraph, count: max(1, paragraphs)).joined(separator: "\n\n").prefix(count))
    }
    private func activityFixture() throws -> [String: Any] {
        let apple = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let file = apple.appendingPathComponent("PersonalAIOSPhase0/OpenSource/apple-health-exporter/app/Tests/Fixtures/activity-update.fixtures.json")
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any])
        let fixtures = try XCTUnwrap(object["fixtures"] as? [String: [String: Any]])
        return try XCTUnwrap(fixtures["single_running"])
    }
    private func cpu() -> Double {
        var time = timespec(); clock_gettime(CLOCK_THREAD_CPUTIME_ID, &time)
        return Double(time.tv_sec) + Double(time.tv_nsec) / 1e9
    }
    /// Runs the window's run loop for `seconds` and returns the main-thread CPU it used.
    private func spin(_ window: NSWindow, _ seconds: Double) -> Double {
        let start = cpu(), end = Date().addingTimeInterval(seconds)
        while Date() < end {
            RunLoop.current.run(mode: .default, before: min(end, Date().addingTimeInterval(0.02)))
            window.layoutIfNeeded(); window.displayIfNeeded()
        }
        return cpu() - start
    }

    func testLongReplyThenShortReplySettles() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("yimi-chat-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let model = try DesktopAppModel(desktop: FakeDesktopControl(), storeURL: root)
        model.connected = true; model.connectionLabel = "已连接 · 测试环境"
        // The production conversation's shape (speaker, length, paragraphs) on the morning of the hang.
        let shape: [(YimiItem.Kind, Int, Int)] = [(.her, 229, 2), (.me, 37, 0), (.her, 17, 0), (.me, 62, 0), (.her, 1080, 4), (.me, 99, 0),
            (.her, 78, 6), (.me, 33, 0), (.her, 14, 0), (.her, 20, 0), (.me, 15, 0), (.her, 50, 0), (.her, 19, 0), (.me, 35, 0),
            (.her, 19, 0), (.her, 80, 2), (.me, 302, 0), (.her, 471, 8), (.me, 128, 0), (.her, 424, 4), (.me, 33, 0), (.her, 117, 2),
            (.me, 30, 0), (.her, 186, 4), (.me, 24, 0), (.her, 49, 0), (.me, 188, 0), (.her, 1715, 32), (.me, 373, 0)]
        let start = Date().addingTimeInterval(-36000)
        model.timeline = shape.enumerated().map { index, row in
            YimiItem(id: "row-\(index)", kind: row.0, text: text(row.1, paragraphs: row.2), date: start.addingTimeInterval(Double(index) * 60), seq: index + 1)
        }
        let host = NSHostingView(rootView: DesktopChatView(model: model))
        let window = NSWindow(contentRect: NSRect(x: -10000, y: -10000, width: 440, height: 660), styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.orderFrontRegardless()
        defer { window.orderOut(nil); window.close() }
        _ = spin(window, 1.5)

        let long = text(700, paragraphs: 10)
        model.timeline.append(YimiItem(id: "her-long", kind: .her, text: String(long.prefix(80)), date: Date(), seq: 100))
        for count in stride(from: 160, through: 700, by: 80) {
            model.timeline[model.timeline.count - 1].text = String(long.prefix(count)); _ = spin(window, 0.05)
        }
        _ = spin(window, 2)
        model.timeline.append(YimiItem(id: "her-short", kind: .her, text: "还有一件小事：明早八点提醒你。", date: Date(), seq: 101))
        _ = spin(window, 2)

        let idle = spin(window, 2)
        XCTAssertLessThan(idle, 0.3, "The chat view graph kept updating with no new input (\(idle) s CPU in 2 s)")
    }

    func testConnectedHeaderIdlesWhileItsDotPulses() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("yimi-header-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let model = try DesktopAppModel(desktop: FakeDesktopControl(), storeURL: root)
        model.connected = true; model.connectionLabel = "已连接 · 测试环境"
        let window = NSWindow(contentRect: NSRect(x: -10000, y: -10000, width: 320, height: 60), styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = NSHostingView(rootView: DesktopIdentityHeader(model: model, showsConnection: false))
        window.orderFrontRegardless()
        defer { window.orderOut(nil); window.close() }
        _ = spin(window, 1)
        let idle = spin(window, 3)
        print("connected header idle main-thread CPU: \(idle) s in 3 s")
        XCTAssertLessThan(idle, 0.3, "The header's live dot re-ran the view graph every frame (\(idle) s CPU in 3 s)")
    }

    func testSettingsToolbarSurvivesConnectionRestarts() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("yimi-settings-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let model = try DesktopAppModel(desktop: FakeDesktopControl(), storeURL: root)
        let defaults = try XCTUnwrap(UserDefaults(suiteName: "yimi-settings-test-" + UUID().uuidString))
        let host = NSHostingController(rootView: DesktopSettingsView(model: model, renderingPane: .modelSettings).defaultAppStorage(defaults))
        host.sceneBridgingOptions = [.title, .toolbars]
        let window = NSWindow(contentRect: NSRect(x: -10000, y: -10000, width: 1000, height: 700),
                              styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false; window.contentViewController = host; window.orderFrontRegardless()
        defer { model.reconnect?.cancel(); window.orderOut(nil); window.close() }
        _ = spin(window, 1)
        let toolbar = try XCTUnwrap(window.toolbar)
        XCTAssertEqual(toolbar.items.count, DesktopSettingsPane.allCases.count)

        let room = ReconnectRoom(), bootstrap = ReconnectBootstrap()
        let coordinator = AssistantSessionCoordinator(bootstrapProvider: bootstrap, realtime: LiveKitSessionAdapter(roomOperator: room),
            mediaPermissions: DesktopMediaPermissionProvider(), locationService: DesktopLocationProvider(), receipts: AppleReceiptStore(),
            ownerDataPairing: { nil }, localWakeCapture: ({}, {}), careIdentity: { nil })
        await coordinator.setObserver { snapshot in Task { @MainActor in await model.accept(snapshot) } }
        model.modelSettings.connect(coordinator)
        try await coordinator.start(AssistantStartIntent(userInitiated: true))
        for _ in 0..<100 where !model.connected { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertTrue(model.connected)
        for _ in 0..<3 {
            await room.emit(.disconnected(errorCode: "network"))
            for _ in 0..<100 where model.connected { try await Task.sleep(for: .milliseconds(10)) }
            XCTAssertFalse(model.connected)
            _ = await coordinator.stop(reasonCode: "desktop_reconnect")
            model.beginCentralSession(); model.modelSettings.connect(coordinator)
            try await coordinator.start(AssistantStartIntent(userInitiated: true))
            for _ in 0..<100 where !model.connected { try await Task.sleep(for: .milliseconds(10)) }
            XCTAssertTrue(model.connected)
            _ = spin(window, 0.2)
            XCTAssertTrue(window.toolbar === toolbar)
            XCTAssertEqual(toolbar.items.count, DesktopSettingsPane.allCases.count)
        }
        _ = await coordinator.stop(reasonCode: "desktop_reconnect")
    }

    func testHistoryWithFinishedAndOffscreenRunningActivitiesSettles() {
        let at = "2026-10-24T00:00:00.000Z", arrival = Date()
        let cards = (0..<160).map { index in
            let running = index >= 80
            let card = CentralActivityCard(id: "perf-\(index)", revision: 1, state: running ? .running : .succeeded,
                summary: "合成任务", step_summary: nil, summary_source: .generic, started_at: at, observed_at: at,
                last_progress_at: at, elapsed_ms: 1000, completed_at: running ? nil : at,
                counts: .init(total: 1, running: running ? 1 : 0, succeeded: running ? 0 : 1, failed: 0, cancelled: 0, partial: nil),
                items: [], omitted_items: 0, failure_reason: nil)
            return ActivityPresentation(update: .init(operation: "activity_update", session_id: "test",
                processed_event_id: card.id, card: card), arrivedAt: arrival)
        }
        let window = NSWindow(contentRect: NSRect(x: -10000, y: -10000, width: 440, height: 660), styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = NSHostingView(rootView: ScrollView { VStack { ForEach(cards) { DesktopActivityCard(activity: $0, collapsed: false) } } })
        window.orderFrontRegardless()
        defer { window.orderOut(nil); window.close() }
        _ = spin(window, 2)
        let idle = spin(window, 3)
        XCTAssertLessThan(idle, 0.3, "Offscreen or completed activity cards kept the chat busy (\(idle) s CPU in 3 s)")
    }

    func testVisibleRunningActivityKeepsAdvancing() throws {
        let apple = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let file = apple.appendingPathComponent("PersonalAIOSPhase0/OpenSource/apple-health-exporter/app/Tests/Fixtures/activity-update.fixtures.json")
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any])
        let fixtures = try XCTUnwrap(object["fixtures"] as? [String: [String: Any]])
        let update = try JSONDecoder().decode(CentralActivityUpdate.self, from: JSONSerialization.data(withJSONObject: XCTUnwrap(fixtures["single_running"])))
        let activity = ActivityPresentation(update: update, arrivedAt: Date())
        let host = NSHostingView(rootView: ScrollView { DesktopActivityCard(activity: activity, collapsed: false) }.environment(\.scenePhase, .active))
        let window = NSWindow(contentRect: NSRect(x: -10000, y: -10000, width: 440, height: 300), styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false; window.contentView = host; window.orderFrontRegardless()
        defer { window.orderOut(nil); window.close() }
        func image() throws -> Data {
            let bitmap = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
            host.cacheDisplay(in: host.bounds, to: bitmap)
            return try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
        }
        _ = spin(window, 1); let before = try image()
        _ = spin(window, 2.2); XCTAssertNotEqual(try image(), before, "A visible running card must keep showing elapsed time")
    }

    func testOffscreenWindowDoesNotAdvanceRunningActivity() async throws {
        let (model, root) = try connectedModel(); defer { try? FileManager.default.removeItem(at: root) }
        let apple = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let file = apple.appendingPathComponent("PersonalAIOSPhase0/OpenSource/apple-health-exporter/app/Tests/Fixtures/activity-update.fixtures.json")
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any])
        let fixtures = try XCTUnwrap(object["fixtures"] as? [String: [String: Any]])
        var state = AssistantCentralTextConsumer()
        try state.reset(binding: .init(sessionID: "session-fixture-1", deviceID: "mac-test", connectionEpoch: "1",
            expectedGatewayIdentity: "gateway", maxPacketBytes: 12288))
        try state.accept(AssistantCentralTextWire.decode(JSONSerialization.data(withJSONObject: XCTUnwrap(fixtures["single_running"]))))
        await model.accept(state)
        let host = NSHostingView(rootView: DesktopChatView(model: model).environment(\.scenePhase, .active))
        let window = NSWindow(contentRect: NSRect(x: -10000, y: -10000, width: 440, height: 660), styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false; window.contentView = host; window.orderFrontRegardless()
        defer { window.orderOut(nil); window.close() }
        func image() throws -> Data {
            let bitmap = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
            host.cacheDisplay(in: host.bounds, to: bitmap)
            return try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
        }
        _ = spin(window, 1); XCTAssertFalse(window.occlusionState.contains(.visible))
        let before = try image(); _ = spin(window, 2.2)
        XCTAssertEqual(try image(), before, "A running card in an offscreen window must not keep ticking")
    }

    func testVoiceConfirmationDisappearsAtExpiry() async throws {
        let (model, root) = try connectedModel(); defer { try? FileManager.default.removeItem(at: root) }
        let id = "01900000-0000-7000-8000-000000000001"
        model.pairing = RealtimeDevicePairing(schema: RealtimeDevicePairing.schema, origin: "https://example.test", deviceID: id,
            userID: id, token: "fixture", governance: .init(purposeScopes: ["personal_assistant"], consentRecordRefs: [id],
            policyDecisionRefs: [id], purposeTokenRefs: [id], capabilityGrantRefs: [id]), media: ["data"],
            pairedAt: "2026-10-17T00:00:00Z", deviceType: "mac", capabilities: ["chat_ui"])
        var state = AssistantCentralTextConsumer()
        try state.reset(binding: .init(sessionID: "expiry-test", deviceID: "mac-test", connectionEpoch: "1",
            expectedGatewayIdentity: "gateway", maxPacketBytes: 12288))
        let packet: [String: Any] = ["schema_version": "paios.central.text-envelope.v1", "session_id": "expiry-test",
            "operation": "voice_confirmations", "confirmations": [["confirmation_id": String(repeating: "b", count: 64),
            "event_id": "d:" + String(repeating: "a", count: 64), "expires_in_ms": 1500,
            "kind": "native_approval", "purpose": "send", "text": "要发送吗？"]]]
        try state.accept(AssistantCentralTextWire.decode(JSONSerialization.data(withJSONObject: packet)))
        await model.accept(state)
        let host = NSHostingView(rootView: DesktopVoiceConfirmationCards(model: model))
        let window = NSWindow(contentRect: NSRect(x: -10000, y: -10000, width: 440, height: 300), styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false; window.contentView = host; window.orderFrontRegardless()
        defer { window.orderOut(nil); window.close() }
        window.layoutIfNeeded(); XCTAssertGreaterThan(host.fittingSize.height, 0)
        try await Task.sleep(for: .seconds(2))
        window.layoutIfNeeded(); XCTAssertEqual(host.fittingSize.height, 0, "Expired approval must disappear")
    }

    // MARK: follow and window

    private func history(_ count: Int) -> [YimiItem] {
        let start = Date().addingTimeInterval(-Double(count) * 60)
        return (0..<count).map { YimiItem(id: "row-\($0)", kind: $0 % 2 == 0 ? .me : .her, text: "第 \($0) 句：" + text(60, paragraphs: 1),
            date: start.addingTimeInterval(Double($0) * 60), seq: $0 + 1) }
    }
    private func scrollView(in view: NSView) -> NSScrollView? {
        if let found = view as? NSScrollView { return found }
        for child in view.subviews { if let found = scrollView(in: child) { return found } }
        return nil
    }
    /// Points of the list below the visible area.
    private func belowFold(_ scroll: NSScrollView) -> CGFloat {
        scroll.documentView.map { $0.frame.height - scroll.contentView.bounds.maxY } ?? 0
    }
    private func chat(_ model: DesktopAppModel) -> (NSWindow, NSScrollView) {
        let window = NSWindow(contentRect: NSRect(x: -10000, y: -10000, width: 440, height: 660), styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = NSHostingView(rootView: DesktopChatView(model: model))
        window.orderBack(nil)
        _ = spin(window, 1)
        return (window, scrollView(in: window.contentView!)!)
    }
    private func connectedModel() throws -> (DesktopAppModel, URL) {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("yimi-chat-" + UUID().uuidString)
        let model = try DesktopAppModel(desktop: FakeDesktopControl(), storeURL: root)
        model.connected = true; model.connectionLabel = "已连接 · 测试环境"
        return (model, root)
    }

    func testOwnerScaleChatUpdatesStayResponsive() async throws {
        let (model, root) = try connectedModel(); defer { try? FileManager.default.removeItem(at: root) }
        let fixture = try activityFixture()
        var state = AssistantCentralTextConsumer()
        try state.reset(binding: .init(sessionID: "session-fixture-1", deviceID: "mac-test", connectionEpoch: "1",
            expectedGatewayIdentity: "gateway", maxPacketBytes: 12288))
        let start = Date().addingTimeInterval(-150 * 60)
        for index in 0..<60 {
            var fields = fixture, card = try XCTUnwrap(fields["card"] as? [String: Any])
            fields["processed_event_id"] = "processed-layout-\(index)"
            card["id"] = "a:layout-\(index)"
            card["started_at"] = ISO8601.utc.string(from: start.addingTimeInterval(Double(30 + 2 * index) * 60 + 30))
            fields["card"] = card
            try state.accept(AssistantCentralTextWire.decode(JSONSerialization.data(withJSONObject: fields)))
        }
        let lengths = [60, 240, 700, 1200, 2000]
        model.timeline = (0..<150).map { index in
            let isCall = [125, 142, 146].contains(index)
            return YimiItem(id: "row-\(index)", kind: index % 2 == 0 ? .me : .her,
                text: text(lengths[index % lengths.count], paragraphs: 4), date: start.addingTimeInterval(Double(index) * 60),
                via: isCall ? "call" : nil, callID: isCall ? "call-\(index)" : nil,
                turn: isCall ? 0 : nil, role: isCall ? "user" : nil, seq: index + 151,
                submissionProcessedID: index >= 30 && (index - 30) % 4 == 0 ? "processed-layout-\((index - 30) / 2)" : nil)
        }
        for item in model.timeline { model.conversation.timeline.upsert(item) }
        await model.accept(state)
        let window = NSWindow(contentRect: NSRect(x: -10000, y: -10000, width: 440, height: 660), styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false; window.contentView = NSHostingView(rootView: DesktopChatView(model: model))
        defer { window.orderOut(nil); window.close() }
        func measure(_ update: () -> Void) -> Double {
            let start = CFAbsoluteTimeGetCurrent(); update()
            var longest = CFAbsoluteTimeGetCurrent() - start
            let end = Date().addingTimeInterval(0.5)
            while Date() < end {
                let pass = CFAbsoluteTimeGetCurrent()
                RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.01))
                window.layoutIfNeeded(); window.displayIfNeeded()
                longest = max(longest, CFAbsoluteTimeGetCurrent() - pass)
            }
            return longest * 1000
        }
        let initial = measure { window.orderBack(nil) }
        let scroll = try XCTUnwrap(scrollView(in: XCTUnwrap(window.contentView)))
        XCTAssertGreaterThan(try XCTUnwrap(scroll.documentView).frame.height, window.frame.height)
        let reply = YimiItem(id: "reply-new", kind: .her, text: text(500, paragraphs: 3), date: Date(), seq: 301)
        let append = measure { model.conversation.timeline.upsert(reply); model.timeline.append(reply) }
        let stream = measure {
            model.timeline[model.timeline.count - 1].text += text(100, paragraphs: 1)
            model.conversation.timeline.upsert(model.timeline.last!)
        }
        var fields = fixture, card = try XCTUnwrap(fields["card"] as? [String: Any])
        fields["processed_event_id"] = "processed-layout-59"; card["id"] = "a:layout-59"; card["revision"] = 4
        card["started_at"] = ISO8601.utc.string(from: start.addingTimeInterval(148 * 60 + 30))
        card["step_summary"] = "更新"; fields["card"] = card
        try state.accept(AssistantCentralTextWire.decode(JSONSerialization.data(withJSONObject: fields)))
        XCTAssertTrue(model.chatEntries.contains { $0.id == "activity-a:layout-59" })
        let activityStart = CFAbsoluteTimeGetCurrent(); await model.accept(state)
        let activityAccept = (CFAbsoluteTimeGetCurrent() - activityStart) * 1000
        let activity = max(activityAccept, measure {})
        print("owner-scale rows=150 cards=60 calls=3 entries=\(model.chatEntries.count) layout ms: initial=\(initial), append=\(append), stream=\(stream), activity=\(activity)")
        XCTAssertLessThanOrEqual(append, 100); XCTAssertLessThanOrEqual(stream, 100); XCTAssertLessThanOrEqual(activity, 100)
        let older: [YimiItem] = (0..<150).map { index in
            let kind: YimiItem.Kind = index % 2 == 0 ? .me : .her
            let date = start.addingTimeInterval(Double(index - 150) * 60)
            return YimiItem(id: "older-\(index)", kind: kind, text: text(lengths[index % 5], paragraphs: 4), date: date, seq: index + 1)
        }
        for item in older { model.conversation.timeline.upsert(item) }
        model.timeline.insert(contentsOf: older, at: 0)
        let expandedReply = YimiItem(id: "reply-expanded", kind: .her, text: text(500, paragraphs: 3), date: Date(), seq: 302)
        let expandedAppend = measure { model.conversation.timeline.upsert(expandedReply); model.timeline.append(expandedReply) }
        let expandedStream = measure {
            model.timeline[model.timeline.count - 1].text += text(100, paragraphs: 1)
            model.conversation.timeline.upsert(model.timeline.last!)
        }
        card["revision"] = 5; card["step_summary"] = "再次更新"; fields["card"] = card
        try state.accept(AssistantCentralTextWire.decode(JSONSerialization.data(withJSONObject: fields)))
        XCTAssertTrue(model.chatEntries.contains { $0.id == "activity-a:layout-59" })
        let expandedActivityStart = CFAbsoluteTimeGetCurrent(); await model.accept(state)
        let expandedActivityAccept = (CFAbsoluteTimeGetCurrent() - expandedActivityStart) * 1000
        let expandedActivity = max(expandedActivityAccept, measure {})
        print("expanded rows=300 cards=60 entries=\(model.chatEntries.count) layout ms: append=\(expandedAppend), stream=\(expandedStream), activity=\(expandedActivity)")
        XCTAssertLessThanOrEqual(expandedAppend, 100); XCTAssertLessThanOrEqual(expandedStream, 100); XCTAssertLessThanOrEqual(expandedActivity, 100)
    }

    func testLargeRestoredHistoryRendersLatestAndSendingClosesExpandedHistory() async throws {
        let (model, root) = try connectedModel(); defer { try? FileManager.default.removeItem(at: root) }
        model.timeline = history(500)
        for item in model.timeline { model.conversation.timeline.upsert(item) }
        var state = AssistantCentralTextConsumer()
        try state.reset(binding: .init(sessionID: "session-fixture-1", deviceID: "mac-test", connectionEpoch: "1",
            expectedGatewayIdentity: "gateway", maxPacketBytes: 12288))
        for index in [440, 495] {
            var fields = try activityFixture(), card = try XCTUnwrap(fields["card"] as? [String: Any])
            fields["processed_event_id"] = "unanchored-\(index)"; card["id"] = "a:unanchored-\(index)"
            card["started_at"] = ISO8601.utc.string(from: model.timeline[index].date.addingTimeInterval(30))
            fields["card"] = card
            try state.accept(AssistantCentralTextWire.decode(JSONSerialization.data(withJSONObject: fields)))
        }
        await model.accept(state)
        XCTAssertEqual(model.chatEntries.first?.id, "message-row-470")
        XCTAssertTrue(model.chatEntries.contains { $0.id == "activity-a:unanchored-495" })
        XCTAssertFalse(model.chatEntries.contains { $0.id == "activity-a:unanchored-440" })
        XCTAssertTrue(model.canLoadOlder)
        await model.loadOlder(); await model.loadOlder()
        XCTAssertEqual(model.chatEntries.first?.id, "message-row-410")
        XCTAssertTrue(model.chatEntries.contains { $0.id == "activity-a:unanchored-440" })
        model.composer.text = "new message"
        await model.send()
        XCTAssertEqual(model.chatEntries.first?.id, "message-row-471")
        XCTAssertTrue(model.chatEntries.contains { $0.id == "message-" + model.timeline.last!.id })
        XCTAssertFalse(model.chatEntries.contains { $0.id == "activity-a:unanchored-440" })
    }

    func testChatDependentCardsRenderOffscreen() async throws {
        let (model, root) = try connectedModel(); defer { try? FileManager.default.removeItem(at: root) }
        var fields = try activityFixture(), activity = try XCTUnwrap(fields["card"] as? [String: Any])
        activity["summary"] = "TASK 86"; fields["card"] = activity
        var state = AssistantCentralTextConsumer()
        try state.reset(binding: .init(sessionID: "session-fixture-1", deviceID: "mac-test", connectionEpoch: "1",
            expectedGatewayIdentity: "gateway", maxPacketBytes: 12288))
        try state.accept(AssistantCentralTextWire.decode(JSONSerialization.data(withJSONObject: fields)))
        await model.accept(state)
        let date = Date()
        model.timeline = [YimiItem(id: "call-line", kind: .me, text: "CALL 84", date: date, via: "call", callID: "call-fixture", turn: 0, role: "user")]
        model.auditEntries = [AuditEntry(id: "file", at: date, tool: "write_file", toolClass: "write", names: ["FILE93.txt"],
            count: 1, decision: "allowed", result: "ok", errorCode: nil, undo: .create, undoneAt: nil, reveal: root.appendingPathComponent("FILE93.txt"))]
        model.confirmations = [CentralPendingConfirmation(confirmation_id: "confirm", kind: "native_approval", text: "CONFIRM 93", expires_in_ms: 240000, answer_on: "phone")]
        let apple = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let paymentFile = apple.appendingPathComponent("PersonalAIOSPhase0/OpenSource/apple-health-exporter/app/Tests/Fixtures/PaymentRound3/payment_cards.json")
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: paymentFile)) as? [String: Any])
        var payment = try XCTUnwrap((object["cards"] as? [[String: Any]])?.first)
        payment["amount_fen"] = 1660; payment["payee"] = "PAYEE 91"; payment["items"] = ["ITEM 91"]
        let card = try JSONDecoder().decode(CentralPaymentCard.self, from: JSONSerialization.data(withJSONObject: payment))
        let checkout = CentralExternalCheckout(type: "external_checkout", action: "open_link", merchant: "SHOP 92", order_id: "order-92",
            amount: .init(value: 1660, unit: "fen"), payment_url: "https://example.test/pay", qr_url: nil, quote_receipt_ref: "quote", payment_status: .unpaid)
        let image = try DesktopUIRenderer.png(VStack(alignment: .leading) {
            DesktopChatView(model: model).frame(width: 500, height: 900)
            DesktopPaymentCard(payment: model.payment, card: card)
            YimiExternalCheckoutCard(card: checkout)
        }.frame(width: 500, height: 1500), size: CGSize(width: 500, height: 1500), scheme: .light)
        let request = VNRecognizeTextRequest(); request.recognitionLanguages = ["zh-Hans", "en-US"]
        try VNImageRequestHandler(cgImage: XCTUnwrap(NSBitmapImageRep(data: image)?.cgImage)).perform([request])
        let text = (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined().uppercased().replacingOccurrences(of: " ", with: "")
        for marker in ["CALL84", "TASK86", "FILE93", "CONFIRM93", "PAYEE91", "SHOP92"] {
            XCTAssertTrue(text.contains(marker), "Missing rendered card: \(marker)")
        }
    }

    func testPinnedListFollowsANewReplyAndAReadingListDoesNotMove() async throws {
        let (model, root) = try connectedModel(); defer { try? FileManager.default.removeItem(at: root) }
        model.timeline = history(400)
        var fields = try activityFixture(), activity = try XCTUnwrap(fields["card"] as? [String: Any])
        fields["processed_event_id"] = "unanchored-scroll"
        activity["started_at"] = ISO8601.utc.string(from: model.timeline.last!.date.addingTimeInterval(30)); fields["card"] = activity
        var state = AssistantCentralTextConsumer()
        try state.reset(binding: .init(sessionID: "session-fixture-1", deviceID: "mac-test", connectionEpoch: "1",
            expectedGatewayIdentity: "gateway", maxPacketBytes: 12288))
        try state.accept(AssistantCentralTextWire.decode(JSONSerialization.data(withJSONObject: fields)))
        fields["processed_event_id"] = "unanchored-scroll-2"; activity["id"] = "a:scroll-2"; fields["card"] = activity
        try state.accept(AssistantCentralTextWire.decode(JSONSerialization.data(withJSONObject: fields)))
        await model.accept(state)
        XCTAssertEqual(model.chatEntries.suffix(2).map(\.id), ["activity-a:fixture-single", "activity-a:scroll-2"])
        let (window, scroll) = chat(model)
        defer { window.orderOut(nil); window.close() }
        XCTAssertLessThan(belowFold(scroll), 40, "opens on the newest row")
        let long = text(900, paragraphs: 6)
        model.timeline.append(YimiItem(id: "her-new", kind: .her, text: String(long.prefix(60)), date: Date(), seq: 1000))
        _ = spin(window, 0.5)
        XCTAssertLessThan(belowFold(scroll), 40, "a reply from another device while at the bottom")
        for count in stride(from: 200, through: 900, by: 140) {
            model.timeline[model.timeline.count - 1].text = String(long.prefix(count)); _ = spin(window, 0.2)
        }
        XCTAssertLessThan(belowFold(scroll), 40, "streaming growth of the last bubble while at the bottom")

        scroll.contentView.scroll(to: NSPoint(x: 0, y: max(0, scroll.contentView.bounds.minY - 1500)))
        scroll.reflectScrolledClipView(scroll.contentView)
        _ = spin(window, 0.5)
        let reading = belowFold(scroll)
        XCTAssertGreaterThan(reading, 500)
        model.timeline.append(YimiItem(id: "her-later", kind: .her, text: "又一条回复", date: Date(), seq: 1001))
        _ = spin(window, 0.5)
        XCTAssertGreaterThan(belowFold(scroll), 500, "reading history: the list grew below and the view stayed")

        for item in model.timeline { model.conversation.timeline.upsert(item) }
        model.composer.text = "刚发的话"; await model.send()
        _ = spin(window, 0.5)
        XCTAssertLessThan(belowFold(scroll), 40, "a line sent from here always shows")
    }
}
