import AppKit
import Foundation
import DesktopKit
@testable import LiveKit
@testable import LiveKitNanopb
import SwiftUI
import Vision
import XCTest

/// A sleep the test releases by hand; a cancelled wait is counted and never retries.
private final class ManualSleep: @unchecked Sendable {
    private let lock = NSLock()
    private var requested: [Duration] = [], waiting: [AsyncStream<Void>.Continuation] = [], cancelledCount = 0
    var delays: [Duration] { lock.withLock { requested } }
    var cancelled: Int { lock.withLock { cancelledCount } }
    func sleep(_ delay: Duration) async throws {
        let (stream, continuation) = AsyncStream<Void>.makeStream()
        lock.withLock { requested.append(delay); waiting.append(continuation) }
        for await _ in stream { return }
        lock.withLock { cancelledCount += 1 }
        throw CancellationError()
    }
    func elapse() { lock.withLock { waiting.isEmpty ? nil : waiting.removeLast() }?.yield(()) }
}

@MainActor final class DesktopReconnectTests: XCTestCase {
    private func deliverSDKStream(_ room: Room, bytes: Data, topic: String, sender: String = "gateway", encrypted: EncryptionType = .gcm) {
        let streamID = UUID().uuidString
        room.incomingStreamManager.handle(.header(.with {
            $0.streamID = streamID; $0.topic = topic; $0.totalLength = UInt64(bytes.count)
            $0.mimeType = "application/json"; $0.attributes = ["v": "1"]
            $0.contentHeader = topic == AssistantCentralTextWire.outputTopic ? .textHeader(.with { _ in }) : .byteHeader(.with { $0.name = "frame" })
        }, sender, encrypted))
        room.incomingStreamManager.handle(.chunk(.with { $0.streamID = streamID; $0.content = bytes }, encrypted))
        room.incomingStreamManager.handle(.trailer(.with { $0.streamID = streamID }, encrypted))
    }

    func testEarlyEncryptedReadyAndDesktopInitializeWaitForJoin() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let core = SystemLiveKitRoomOperator(encryptionProvider: UnavailableLiveKitEncryptionOptionsProvider()), room = Room()
        let initialReady = expectation(description: "encrypted ready arrives during join")
        let initialReply = expectation(description: "initial initialize is answered")
        let premature = expectation(description: "desktop dispatch waits for SDK connected"); premature.isInverted = true
        let binding = CentralTransportBinding(sessionID: "session", deviceID: "mac", connectionEpoch: "1", expectedGatewayIdentity: "gateway", maxPacketBytes: 12288)
        _ = try core.beginAttempt(attemptID: 1, events: { event in
            if case .centralText = event {
                if room.connectionState == .connecting { initialReady.fulfill() }
            }
        }, capabilities: .none, roomName: "room", centralBinding: binding)
        XCTAssertTrue(core.attachRoom(room, attemptID: 1))
        let dependencies = ConnectionDependencies(room: room, roomOptions: RoomOptions(encryptionOptions: EncryptionOptions(keyProvider: BaseKeyProvider(isSharedKey: true), encryptionType: .gcm)))
        try room._state.mutate {
            try $0.stage.begin(dependencies); $0.connectionState = .connecting
            _ = $0.updateRemoteParticipant(info: .with { $0.sid = "PA_gateway"; $0.identity = "gateway" }, room: room)
        }
        let wire = try DesktopSessionTransport(room: core, temporary: root.appendingPathComponent("incoming"))
        let desktop = try Desktop(store: root.appendingPathComponent("state"), resources: root)
        await desktop.start(transport: RotationWire(wire: wire) { object in
            XCTAssertEqual(room.connectionState, .connected)
            if room.connectionState != .connected { premature.fulfill() }
            XCTAssertNotNil(object["result"])
            if object["id"] as? String == "initial" { initialReply.fulfill() }
        })
        try await core.registerCentralByteStreams(in: room, attemptID: 1)
        let ready = try JSONSerialization.data(withJSONObject: ["schema_version": AssistantCentralTextWire.schema, "operation": "ready", "session_id": "session"])
        func initialize(_ id: String) throws -> Data {
            try JSONSerialization.data(withJSONObject: ["jsonrpc": "2.0", "id": id, "method": "initialize",
                "params": ["protocolVersion": "2025-11-25", "capabilities": [:], "clientInfo": ["name": "relay", "version": "1"]]])
        }
        deliverSDKStream(room, bytes: ready, topic: AssistantCentralTextWire.outputTopic)
        deliverSDKStream(room, bytes: try initialize("initial"), topic: DesktopSessionTransport.frameTopic)
        await fulfillment(of: [initialReady], timeout: 2)
        await fulfillment(of: [premature], timeout: 10.2)
        room._state.mutate { $0.connectionState = .connected }; core.roomDidConnect(room)
        await fulfillment(of: [initialReply], timeout: 2)
        await core.stop(attemptID: 1); wire.finish(); await desktop.stop(); try await wire.removeTemporaryFiles()
    }

    func testSDKReadyRejectsWrongSenderPlaintextAndRetiredRoom() async throws {
        let core = SystemLiveKitRoomOperator(encryptionProvider: UnavailableLiveKitEncryptionOptionsProvider())
        let rejected = expectation(description: "untrusted ready is rejected"); rejected.isInverted = true
        let binding = CentralTransportBinding(sessionID: "session", deviceID: "mac", connectionEpoch: "1", expectedGatewayIdentity: "gateway", maxPacketBytes: 12288)
        func adopt(_ room: Room, attempt: UInt64, events: @escaping @Sendable (AssistantRealtimeEvent) -> Void) throws {
            _ = try core.beginAttempt(attemptID: attempt, events: events, capabilities: .none, roomName: "room", centralBinding: binding)
            XCTAssertTrue(core.attachRoom(room, attemptID: attempt))
            let dependencies = ConnectionDependencies(room: room, roomOptions: RoomOptions(encryptionOptions: EncryptionOptions(keyProvider: BaseKeyProvider(isSharedKey: true), encryptionType: .gcm)))
            try room._state.mutate { try $0.stage.begin(dependencies); $0.connectionState = .connecting }
        }
        let old = Room()
        try adopt(old, attempt: 1) { if case .centralText = $0 { rejected.fulfill() } }
        try await core.registerCentralByteStreams(in: old, attemptID: 1)
        let ready = try JSONSerialization.data(withJSONObject: ["schema_version": AssistantCentralTextWire.schema, "operation": "ready", "session_id": "session"])
        deliverSDKStream(old, bytes: ready, topic: AssistantCentralTextWire.outputTopic, sender: "intruder")
        deliverSDKStream(old, bytes: ready, topic: AssistantCentralTextWire.outputTopic, encrypted: .none)
        await fulfillment(of: [rejected], timeout: 0.1)
        let retired = expectation(description: "retired room ready is rejected"); retired.isInverted = true
        let fresh = expectation(description: "fresh room ready is accepted during join")
        let lock = NSLock(); var freshSent = false
        let current = Room()
        await core.stop(attemptID: 1)
        try adopt(current, attempt: 2) { event in
            if case .centralText = event { (lock.withLock { freshSent } ? fresh : retired).fulfill() }
        }
        try await core.registerCentralByteStreams(in: current, attemptID: 2)
        deliverSDKStream(old, bytes: ready, topic: AssistantCentralTextWire.outputTopic)
        await fulfillment(of: [retired], timeout: 0.1)
        lock.withLock { freshSent = true }
        deliverSDKStream(current, bytes: ready, topic: AssistantCentralTextWire.outputTopic)
        await fulfillment(of: [fresh], timeout: 2)
        await core.stop(attemptID: 2); await old.disconnect()
    }

    func testCentralRoomAliasDoesNotReplaceTheJoinedRoomIdentity() throws {
        let central = CentralTransportBinding(sessionID: "continuity", deviceID: "00000000-0000-4000-8000-000000000019",
            connectionEpoch: "1", expectedGatewayIdentity: "gateway", maxPacketBytes: 12_288)
        let binding = try AssistantLiveKitDataBinding(joinedRoomName: "paios-r-projected", expectedRoomName: "opaque-room-alias",
            roomSID: "RM_actual", participantIdentity: "paios-t-projected", participantAttributes: [:],
            bootstrapCanPublishData: true, runtimeCanPublishData: true, roomIsConnected: true, centralBinding: central)
        XCTAssertEqual(binding.sessionID, "paios-r-projected")
        XCTAssertEqual(binding.connectionID, "rm_actual")
        let legacyAttributes = ["device_id": "iphone_fixture", "client_instance_id": "client_fixture",
            "device_class": "iphone", "schema_version": AssistantRealtimeDataEvent.schemaVersion]
        _ = try AssistantLiveKitDataBinding(joinedRoomName: "legacy_room", expectedRoomName: "legacy_room", roomSID: "RM_actual",
            participantIdentity: "iphone_fixture", participantAttributes: legacyAttributes,
            bootstrapCanPublishData: true, runtimeCanPublishData: true, roomIsConnected: true)
        XCTAssertThrowsError(try AssistantLiveKitDataBinding(joinedRoomName: "legacy_room", expectedRoomName: "other_room",
            roomSID: "RM_actual", participantIdentity: "iphone_fixture", participantAttributes: legacyAttributes,
            bootstrapCanPublishData: true, runtimeCanPublishData: true, roomIsConnected: true)) {
            XCTAssertEqual($0 as? LiveKitSessionError, .invalidPublisherBinding)
        }
    }

    /// Opt in with a local SFU fixture; the Node relay owns response assertions.
    func testRealSFUDesktopHandshake() async throws {
        guard let path = ProcessInfo.processInfo.environment["PAIOS_DESKTOP_SFU_CONFIG"] else {
            throw XCTSkip("PAIOS_DESKTOP_SFU_CONFIG is not configured")
        }
        let fixture = try JSONDecoder().decode(SFUFixture.self, from: Data(contentsOf: URL(fileURLWithPath: path)))
        let root = URL(fileURLWithPath: fixture.root, isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        let room = SystemLiveKitRoomOperator(encryptionProvider: SFUEncryptionProvider(key: fixture.key))
        let wire = try DesktopSessionTransport(room: room, temporary: root.appendingPathComponent("incoming"))
        let desktop = try Desktop(store: root.appendingPathComponent("state"), resources: root)
        let ready = expectation(description: "relay accepted encrypted Desktop handshake")
        let audit = expectation(description: "native list_allowed_directories completed")
        let completed = expectation(description: "relay received tool response and sent pause")
        let encrypted = expectation(description: "Core verified data channel encryption")
        let stream = desktop.subscribe()
        let observer = Task {
            var sawReady = false, sawAudit = false
            for await event in stream {
                if event == .ready(true), !sawReady { sawReady = true; ready.fulfill() }
                if case .audit(let row) = event,
                   row.tool == "list_allowed_directories", row.result == "ok", !sawAudit {
                    sawAudit = true; audit.fulfill()
                }
                if case .pause(let state) = event, state.paused, sawReady && sawAudit {
                    completed.fulfill(); break
                }
            }
        }
        await desktop.start(transport: wire)
        let request = AssistantRealtimeConnectRequest(
            details: AssistantConnectionDetails(serverURL: fixture.url, roomName: fixture.roomName,
                participantToken: fixture.token,
                capabilities: AssistantMediaCapabilities(publishableSources: [], canPublishData: true)),
            intent: AssistantStartIntent(userInitiated: true),
            centralBinding: CentralTransportBinding(sessionID: "sfu-test-session",
                deviceID: "00000000-0000-4000-8000-000000000019", connectionEpoch: "sfu-test-epoch",
                expectedGatewayIdentity: fixture.gatewayIdentity, maxPacketBytes: 15_000))
        do {
            try await room.connect(request, attemptID: 1) { event in
                if case .encryptionActive = event { encrypted.fulfill() }
            }
            // Gate relay attach on completed Core setup, without touching the app GUI.
            try Data().write(to: root.appendingPathComponent("connected"))
            await fulfillment(of: [encrypted, ready, audit, completed], timeout: 40)
            let rows = try await desktop.audit(before: nil, limit: 10)
            XCTAssertTrue(rows.contains { $0.tool == "list_allowed_directories" && $0.result == "ok" })
        } catch {
            observer.cancel(); wire.finish(); await desktop.stop(); await room.stop(attemptID: 1)
            try await wire.removeTemporaryFiles()
            throw error
        }
        observer.cancel(); wire.finish(); await desktop.stop(); await room.stop(attemptID: 1)
        try await wire.removeTemporaryFiles()
    }

    private var revision: UInt64 = 0
    private func accept(_ model: DesktopAppModel, _ state: AssistantSessionState) async {
        revision += 1
        await model.accept(AssistantSessionSnapshot(state: state, revision: revision,
            isRestoringPendingStop: false, hasPendingStop: false, pendingStopRecoveryFailed: false))
    }
    private func until(_ condition: () -> Bool) async throws {
        for _ in 0..<2000 where !condition() { try await Task.sleep(for: .milliseconds(1)) }
        XCTAssertTrue(condition())
    }
    private func within(_ delay: Duration, attempt: Int) -> Bool {
        let base = Duration.seconds(min(30, 1 << attempt))
        return delay >= base / 2 && delay <= base
    }

    func testToolListThroughTransportWhileMainThreadIsBusy() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let room = SystemLiveKitRoomOperator(encryptionProvider: UnavailableLiveKitEncryptionOptionsProvider())
        let wire = try DesktopSessionTransport(room: room, temporary: root.appendingPathComponent("incoming"))
        let desktop = try Desktop(store: root.appendingPathComponent("state"), resources: root)
        let replied = DispatchSemaphore(value: 0)
        let sink = RotationWire(wire: wire) { object in
            if object["id"] as? String == "busy-ui", object["result"] != nil { replied.signal() }
        }
        await desktop.start(transport: sink)
        let bytes = try JSONSerialization.data(withJSONObject: ["jsonrpc": "2.0", "id": "busy-ui", "method": "tools/list"])
        let source = StreamReaderSource { continuation in continuation.yield(bytes); continuation.finish() }
        let reader = ByteStreamReader(info: ByteStreamInfo(id: UUID().uuidString,
            topic: DesktopSessionTransport.frameTopic, timestamp: Date(), totalLength: bytes.count,
            attributes: ["v": "1"], encryptionType: .gcm, mimeType: "application/json", name: "frame"), source: source)
        let input = Task.detached { try await wire.receive(topic: DesktopSessionTransport.frameTopic, reader: reader, current: { true }, progress: {}) }
        let result = replied.wait(timeout: .now() + 2)
        try await input.value
        XCTAssertEqual(result, .success, "tools/list must not wait for the UI thread")
        wire.finish(); await desktop.stop(); try await wire.removeTemporaryFiles()
    }

    func testRoomRotationKeepsDesktopSubscriptionsAndInvalidatesRelayReadiness() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let room = SystemLiveKitRoomOperator(encryptionProvider: UnavailableLiveKitEncryptionOptionsProvider())
        let wire = try DesktopSessionTransport(room: room, temporary: root.appendingPathComponent("incoming"))
        let desktop = try Desktop(store: root.appendingPathComponent("state"), resources: root)
        var events = desktop.subscribe().makeAsyncIterator()
        let before = expectation(description: "initial handshake answered")
        let after = expectation(description: "new handshake and native tool call answered after rotation")
        after.expectedFulfillmentCount = 2
        let sink = RotationWire(wire: wire) { object in
            if object["id"] as? String == "before" { before.fulfill() }
            if ["after", "native-call"].contains(object["id"] as? String ?? "") {
                XCTAssertNotNil(object["result"])
                if object["id"] as? String == "native-call" {
                    let result = object["result"] as? [String: Any]
                    XCTAssertNotEqual(result?["isError"] as? Bool, true)
                    let structured = result?["structuredContent"] as? [String: Any]
                    XCTAssertEqual((structured?["directories"] as? [Any])?.count, 0)
                }
                after.fulfill()
            }
        }
        await desktop.start(transport: sink)
        let initialize: [String: Any] = ["protocolVersion": "2025-11-25", "capabilities": [:], "clientInfo": ["name": "relay", "version": "1"]]
        func deliver(_ id: String, method: String, params: [String: Any]) async throws {
            let bytes = try JSONSerialization.data(withJSONObject: ["jsonrpc": "2.0", "id": id, "method": method, "params": params])
            let source = StreamReaderSource { continuation in
                continuation.yield(bytes); continuation.finish()
            }
            let reader = ByteStreamReader(info: ByteStreamInfo(id: UUID().uuidString,
                topic: DesktopSessionTransport.frameTopic, timestamp: Date(), totalLength: bytes.count,
                attributes: ["v": "1"], encryptionType: .gcm, mimeType: "application/json", name: "frame"), source: source)
            try await wire.receive(topic: DesktopSessionTransport.frameTopic, reader: reader, current: { true }, progress: {})
        }
        try await deliver("before", method: "initialize", params: initialize)
        await fulfillment(of: [before], timeout: 2)
        _ = await events.next() // initialize invalidates the previous relay confirmation.
        wire.rotate(reopen: true)
        let reset = await events.next()
        XCTAssertEqual(reset, .ready(false))
        try await deliver("after", method: "initialize", params: initialize)
        try await deliver("native-call", method: "tools/call", params: ["name": "list_allowed_directories", "arguments": [:]])
        await fulfillment(of: [after], timeout: 2)
        let audit = try await desktop.audit(before: nil, limit: 10)
        XCTAssertTrue(audit.contains { $0.tool == "list_allowed_directories" && $0.result == "ok" })
        wire.finish(); await desktop.stop(); try await wire.removeTemporaryFiles()
    }

    func testTransientSnapshotsDoNotRetireTheLogicalDesktopTransport() async throws {
        let control = FakeDesktopControl()
        let model = try DesktopAppModel(desktop: control,
            storeURL: FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString))
        await accept(model, .active(encryptionActive: true))
        await accept(model, .reconnecting)
        XCTAssertFalse(model.connected); XCTAssertFalse(model.desktopReady)
        await accept(model, .encryptionPreparing)
        await accept(model, .active(encryptionActive: true))
        let stops = await control.stopCalls
        XCTAssertEqual(stops, 0)
        XCTAssertTrue(model.connected)
        XCTAssertFalse(model.desktopReady, "an active room still needs the relay's readiness confirmation")
    }

    func testDelayDoublesWithJitterAndIsCappedAtThirtySeconds() {
        XCTAssertEqual(AssistantReconnectBackoff.delay(attempt: 0, jitter: 0), .milliseconds(500))
        XCTAssertEqual(AssistantReconnectBackoff.delay(attempt: 0, jitter: 1), .seconds(1))
        XCTAssertEqual(AssistantReconnectBackoff.delay(attempt: 3, jitter: 1), .seconds(8))
        XCTAssertEqual(AssistantReconnectBackoff.delay(attempt: 5, jitter: 1), .seconds(30))
        XCTAssertEqual(AssistantReconnectBackoff.delay(attempt: 60, jitter: 1), .seconds(30))
        XCTAssertEqual(AssistantReconnectBackoff.delay(attempt: 60, jitter: 0), .seconds(15))
    }

    /// Regression: one failed first connect became 20+ bootstraps a minute, each replacing the last before it connected.
    func testFailedConnectionWaitsOneGrowingDelayNeverOverlapsAndResetsOnSuccess() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let clock = ManualSleep()
        let model = try DesktopAppModel(desktop: FakeDesktopControl(), storeURL: root, sleep: { try await clock.sleep($0) })
        for _ in 0..<5 { await accept(model, .failed(code: "network")) }
        try await until { clock.delays.count == 1 }
        XCTAssertNotNil(model.reconnect)
        XCTAssertEqual(clock.delays.count, 1, "failures while a retry waits never start another attempt")
        XCTAssertFalse(model.connected); XCTAssertNil(model.error)
        for attempt in 1...6 {
            clock.elapse(); try await until { model.reconnect == nil }
            await accept(model, .failed(code: "network")); try await until { clock.delays.count == attempt + 1 }
        }
        for (attempt, delay) in clock.delays.enumerated() { XCTAssertTrue(within(delay, attempt: attempt), "attempt \(attempt): \(delay)") }

        await accept(model, .active(encryptionActive: true))
        XCTAssertTrue(model.connected); XCTAssertNil(model.reconnect)
        try await until { clock.cancelled == 1 }
        await accept(model, .failed(code: "network")); try await until { clock.delays.count == 8 }
        XCTAssertTrue(within(clock.delays[7], attempt: 0), "a connection resets the delay")

        await model.connect()
        XCTAssertNil(model.reconnect); try await until { clock.cancelled == 2 }
        await accept(model, .failed(code: "network")); try await until { clock.delays.count == 9 }
        XCTAssertTrue(within(clock.delays[8], attempt: 1), "a tap retries at once; only a connection resets the delay")
    }

    /// A room the gateway left fails its binding; the Mac starts one fresh connection (bootstrap) on the shared backoff.
    func testGatewayLeftSchedulesOneFreshConnection() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let clock = ManualSleep()
        let model = try DesktopAppModel(desktop: FakeDesktopControl(), storeURL: root, sleep: { try await clock.sleep($0) })
        for _ in 0..<3 { await accept(model, .failed(code: LiveKitSessionAdapter.gatewayLeftCode)) }
        try await until { clock.delays.count == 1 }
        XCTAssertNotNil(model.reconnect); XCTAssertTrue(within(clock.delays[0], attempt: 0))
    }

    func testNetworkLossDuringFirstJoinReleasesStartAndAllowsFreshConnection() async throws {
        let room = ReconnectRoom(), bootstrap = ReconnectBootstrap()
        await room.failNextConnect()
        let coordinator = AssistantSessionCoordinator(bootstrapProvider: bootstrap, realtime: LiveKitSessionAdapter(roomOperator: room),
            mediaPermissions: DesktopMediaPermissionProvider(), locationService: DesktopLocationProvider(), receipts: AppleReceiptStore(),
            ownerDataPairing: { nil }, localWakeCapture: ({}, {}), careIdentity: { nil })
        let finished = expectation(description: "lost first connection returns")
        let first = Task {
            do { try await coordinator.start(AssistantStartIntent(userInitiated: true)); XCTFail("lost room returned success") }
            catch { }
            finished.fulfill()
        }
        let result = await XCTWaiter.fulfillment(of: [finished], timeout: 3)
        XCTAssertEqual(result, .completed)
        guard result == .completed else { first.cancel(); return }
        try await coordinator.ensureActive(AssistantStartIntent(userInitiated: true))
        let state = await coordinator.snapshot(), starts = await bootstrap.starts
        XCTAssertEqual(state, .active(encryptionActive: true))
        XCTAssertEqual(starts, 2, "the retired connection needs a fresh bootstrap")
        _ = await coordinator.stop()
    }

    func testRestoredAndChangedNetworkPathStartsPendingRetry() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let id = "01900000-0000-7000-8000-000000000001"
        let pairing = RealtimeDevicePairing(schema: RealtimeDevicePairing.schema, origin: "https://example.test", deviceID: id,
            userID: id, token: "test-pairing-token-00000000", governance: .init(purposeScopes: ["personal_assistant"],
            consentRecordRefs: [id], policyDecisionRefs: [id], purposeTokenRefs: [id], capabilityGrantRefs: [id]),
            media: ["data"], pairedAt: "2026-10-17T00:00:00Z", deviceType: "mac", capabilities: ["display", "chat_ui", "desktop_tools"])
        let persistence = PairingMemoryPersistence()
        let store = try DesktopPairingStore(pairingStore: persistence, recipientStore: persistence)
        let configuration = URLSessionConfiguration.ephemeral; configuration.protocolClasses = [CapabilityDeclarationURLProtocol.self]
        let session = URLSession(configuration: configuration), lock = NSLock(), clock = ManualSleep(), network = ReconnectNetworkMonitor()
        let gate = DispatchSemaphore(value: 0)
        var requests = 0
        CapabilityDeclarationURLProtocol.handler = { _ in
            let number = lock.withLock { requests += 1; return requests }
            if number == 3 { gate.wait() }
            throw URLError(.networkConnectionLost)
        }
        defer { gate.signal(); session.invalidateAndCancel(); CapabilityDeclarationURLProtocol.handler = nil }
        let controller = try DesktopPairingController(store: store, session: session)
        let model = try DesktopAppModel(desktop: FakeDesktopControl(), pairingController: controller, storeURL: root,
            sleep: { try await clock.sleep($0) }, networkMonitor: network)
        try store.replacePairingData(JSONEncoder().encode(pairing)); model.pairing = pairing
        await model.activate()
        try await until { lock.withLock { requests == 1 } }
        try await until { clock.delays.count >= 2 }
        let path = AssistantNetworkPathState(status: .satisfied, isExpensive: false, isConstrained: false, usesWiFi: true, usesCellular: false)
        network.send(path)
        try await until { lock.withLock { requests == 2 } }
        try await until { clock.delays.count >= 3 }
        network.send(path) // A different Wi-Fi can have the same summary of interface types.
        try await until { lock.withLock { requests == 3 } }
        network.send(path)
        try await Task.sleep(for: .milliseconds(50))
        gate.signal()
        try await until { lock.withLock { requests == 4 } }
        model.reconnect?.cancel()
    }

    func testRetryStillStartsWhenPreviousConnectionHasNotFinished() async throws {
        let root = URL(fileURLWithPath: ProcessInfo.processInfo.environment["TMPDIR"]!).appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let id = "01900000-0000-7000-8000-000000000001"
        let pairing = RealtimeDevicePairing(schema: RealtimeDevicePairing.schema, origin: "https://example.test", deviceID: id,
            userID: id, token: "test-pairing-token-00000000", governance: .init(purposeScopes: ["personal_assistant"],
            consentRecordRefs: [id], policyDecisionRefs: [id], purposeTokenRefs: [id], capabilityGrantRefs: [id]),
            media: ["data"], pairedAt: "2026-10-17T00:00:00Z", deviceType: "mac", capabilities: ["display", "chat_ui", "desktop_tools"])
        let persistence = PairingMemoryPersistence()
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [CapabilityDeclarationURLProtocol.self]
        let session = URLSession(configuration: configuration), gate = DispatchSemaphore(value: 0), lock = NSLock()
        var requests = 0
        CapabilityDeclarationURLProtocol.status = 503
        CapabilityDeclarationURLProtocol.handler = { _ in
            let number = lock.withLock { requests += 1; return requests }
            if number == 1 { gate.wait(); throw URLError(.notConnectedToInternet) }
            return Data("{}".utf8)
        }
        defer { gate.signal(); session.invalidateAndCancel(); CapabilityDeclarationURLProtocol.handler = nil; CapabilityDeclarationURLProtocol.status = 200 }
        let store = try DesktopPairingStore(pairingStore: persistence, recipientStore: persistence)
        let controller = try DesktopPairingController(store: store, session: session)
        let clock = ManualSleep()
        let model = try DesktopAppModel(desktop: FakeDesktopControl(), pairingController: controller, storeURL: root, sleep: { try await clock.sleep($0) })
        try store.replacePairingData(JSONEncoder().encode(pairing)); model.pairing = pairing
        let first = Task { await model.connect() }
        try await until { lock.withLock { requests == 1 } }
        await accept(model, .failed(code: LiveKitSessionAdapter.gatewayLeftCode))
        try await until { clock.delays.count == 2 }
        await model.connect()
        clock.elapse()
        try await Task.sleep(for: .milliseconds(50))
        gate.signal(); await first.value
        try await until { clock.delays.count == 3 }
        clock.elapse()
        try await until { lock.withLock { requests == 2 } }
        XCTAssertLessThanOrEqual(clock.delays[2], .seconds(30))
        try await until { clock.delays.count == 4 }
        model.reconnect?.cancel()
        clock.elapse()
        clock.elapse()
        try await until { !model.connectionLabel.isEmpty }
        XCTAssertEqual(model.connectionLabel, "依米正在恢复连接，请稍等")
        XCTAssertNil(model.error, "automatic reconnect must not blame the owner's network")
    }

    func testStalledMacRoomLeavesAfterTenSecondsEvenWhenReconnectRepeats() async throws {
        let room = ReconnectRoom(), adapter = LiveKitSessionAdapter(roomOperator: room)
        let binding = CentralTransportBinding(sessionID: "session", deviceID: "mac", connectionEpoch: "1",
            expectedGatewayIdentity: "gateway", maxPacketBytes: 12_288, deviceClass: "mac")
        let request = AssistantRealtimeConnectRequest(details: AssistantConnectionDetails(
            serverURL: URL(string: "wss://example.test")!, roomName: "room", participantToken: "fixture",
            capabilities: AssistantMediaCapabilities(publishableSources: [], canPublishData: true)),
            intent: AssistantStartIntent(userInitiated: true), centralBinding: binding)
        let timedOut = expectation(description: "stalled room is retired")
        try await adapter.connect(request) { event in
            if event == .disconnected(errorCode: "reconnect_timeout") { timedOut.fulfill() }
        }
        let start = Date()
        await room.emit(.reconnecting)
        try await Task.sleep(for: .seconds(5))
        await room.emit(.reconnecting)
        await fulfillment(of: [timedOut], timeout: 12)
        XCTAssertLessThan(Date().timeIntervalSince(start), 15)
        await adapter.stop()
    }

    // Fake room events and manually driven snapshots; this does not exercise the app lifecycle.
    func testFakeGatewayRestartSoak() async throws {
        let env = ProcessInfo.processInfo.environment
        guard env["PAIOS_RECONNECT_SOAK"] == "1" || env["TEST_RUNNER_PAIOS_RECONNECT_SOAK"] == "1" else {
            throw XCTSkip("Ten-minute reconnect soak is opt-in")
        }
        let root = URL(fileURLWithPath: env["TMPDIR"]!).appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let model = try DesktopAppModel(desktop: FakeDesktopControl(), storeURL: root)
        let room = ReconnectRoom(), adapter = LiveKitSessionAdapter(roomOperator: room)
        let binding = CentralTransportBinding(sessionID: "session", deviceID: "mac", connectionEpoch: "1",
            expectedGatewayIdentity: "gateway", maxPacketBytes: 12_288, deviceClass: "mac")
        let request = AssistantRealtimeConnectRequest(details: AssistantConnectionDetails(
            serverURL: URL(string: "wss://example.test")!, roomName: "room", participantToken: "fixture",
            capabilities: AssistantMediaCapabilities(publishableSources: [], canPublishData: true)),
            intent: AssistantStartIntent(userInitiated: true), centralBinding: binding)
        let left = expectation(description: "fake gateway left")
        try await adapter.connect(request) { if $0 == .disconnected(errorCode: LiveKitSessionAdapter.gatewayLeftCode) { left.fulfill() } }
        await accept(model, .active(encryptionActive: true))
        await room.emit(.reconnecting); await accept(model, .reconnecting)
        await room.emit(.disconnected(errorCode: LiveKitSessionAdapter.gatewayLeftCode))
        await fulfillment(of: [left], timeout: 5)
        await accept(model, .failed(code: LiveKitSessionAdapter.gatewayLeftCode))
        await adapter.stop()
        try await adapter.connect(request) { _ in }
        await accept(model, .active(encryptionActive: true))

        let start = ContinuousClock.now
        for sample in 0...20 {
            let data = try DesktopUIRenderer.png(DesktopChatView(model: model), size: CGSize(width: 440, height: 660), scheme: .light)
            let image = try XCTUnwrap(NSBitmapImageRep(data: data)?.cgImage)
            let ocr = VNRecognizeTextRequest(); ocr.recognitionLanguages = ["zh-Hans", "en-US"]
            try VNImageRequestHandler(cgImage: image).perform([ocr])
            let text = (ocr.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined().filter { !$0.isWhitespace }
            XCTAssertTrue(text.contains("电脑操作") && text.contains("可手动暂停"), "status missing at sample \(sample): \(text)")
            if sample < 20 { try await Task.sleep(for: .seconds(30)) }
        }
        XCTAssertGreaterThanOrEqual(start.duration(to: .now), .seconds(600))
        await adapter.stop()
    }

    func testOfflineMessageRemainsQueuedDuringReconnectAndWarningWaitsAMinute() async throws {
        let root = URL(fileURLWithPath: ProcessInfo.processInfo.environment["TMPDIR"]!).appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let clock = ManualSleep(), model = try DesktopAppModel(desktop: FakeDesktopControl(), storeURL: root, sleep: { try await clock.sleep($0) })
        model.composer.text = "先前未发送的消息"
        await model.send()
        let failed = try XCTUnwrap(model.timeline.first)
        let id = "01900000-0000-7000-8000-000000000001"
        model.pairing = RealtimeDevicePairing(schema: RealtimeDevicePairing.schema, origin: "https://example.test", deviceID: id,
            userID: id, token: "test-pairing-token-00000000", governance: .init(purposeScopes: ["personal_assistant"],
            consentRecordRefs: [id], policyDecisionRefs: [id], purposeTokenRefs: [id], capabilityGrantRefs: [id]),
            media: ["data"], pairedAt: "2026-10-17T00:00:00Z", deviceType: "mac", capabilities: ["display", "chat_ui"])
        await accept(model, .reconnecting)
        try await until { !clock.delays.isEmpty }
        XCTAssertEqual(model.presenceLabel, "")
        await model.retry(failed)
        XCTAssertNil(model.error, "a temporary disconnection does not immediately show a send error")
        model.composer.text = "离线时写的消息"
        await model.send()
        model.beginCentralSession()
        await model.accept(AssistantCentralTextConsumer())
        XCTAssertEqual(model.timeline.first(where: { $0.text == "离线时写的消息" })?.delivery, .sending)
        XCTAssertTrue(model.composer.text.isEmpty)
        clock.elapse(); try await until { !model.connectionLabel.isEmpty }
        XCTAssertEqual(model.connectionLabel, "依米正在恢复连接，请稍等")
        XCTAssertEqual(model.error, "暂时无法发送，请连接后重试。")
    }

    /// RQ-271: a typed send the gateway never admits (the room stopped delivering our packets) is noticed by the admission
    /// wait, keeps 发送中, and goes out again byte-identical (same event ID and capture time, which the gateway
    /// deduplicates) once the next connection is active. Only when that connection loses it too does it fail with 重试发送.
    func testUnadmittedSendIsResentIdenticallyAfterReconnectAndFailsOnlyAfterASecondLoss() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let clock = ManualSleep(), model = try DesktopAppModel(desktop: FakeDesktopControl(), storeURL: root, sleep: { try await clock.sleep($0) })
        let id = "01900000-0000-7000-8000-000000000001"
        let pairing = RealtimeDevicePairing(schema: RealtimeDevicePairing.schema, origin: "https://example.test", deviceID: id,
            userID: id, token: "test-pairing-token-00000000", governance: .init(purposeScopes: ["personal_assistant"],
            consentRecordRefs: [id], policyDecisionRefs: [id], purposeTokenRefs: [id], capabilityGrantRefs: [id]),
            media: ["data"], pairedAt: "2026-10-17T00:00:00Z", deviceType: "mac", capabilities: ["display", "chat_ui"])
        model.pairing = pairing
        func wait(_ condition: () -> Bool) async throws {
            for _ in 0..<800 where !condition() { try await Task.sleep(for: .milliseconds(10)) }
            XCTAssertTrue(condition())
        }
        func connect(_ room: ReconnectRoom) async throws {
            let coordinator = AssistantSessionCoordinator(bootstrapProvider: ReconnectBootstrap(), realtime: LiveKitSessionAdapter(roomOperator: room),
                mediaPermissions: DesktopMediaPermissionProvider(), locationService: DesktopLocationProvider(), receipts: AppleReceiptStore(),
                ownerDataPairing: { nil }, localWakeCapture: ({}, {}), voiceSendConfirmationWait: 1,
                careIdentity: { (CentralOwnerDataIdentity.pairing(pairing), "mac") })
            model.session = coordinator
            await coordinator.setObserver { snapshot in Task { @MainActor in await model.accept(snapshot) } }
            await coordinator.setCentralTextObserver { consumer in Task { @MainActor in await model.accept(consumer) } }
            try await coordinator.start(AssistantStartIntent(userInitiated: true))
            try await wait { model.connected }
        }
        let first = ReconnectRoom(), second = ReconnectRoom()
        try await connect(first)
        model.composer.text = "帮我订明天的票"; await model.send()
        let row = try XCTUnwrap(model.timeline.first)
        try await wait { !model.connected }
        model.beginCentralSession()
        XCTAssertEqual(model.timeline.first?.delivery, .sending, "never acknowledged, so never cleared")
        try await connect(second)
        var resent: Data?
        for _ in 0..<800 where resent == nil { resent = await second.submits.first; try await Task.sleep(for: .milliseconds(10)) }
        let sent = await first.submits.first
        XCTAssertNotNil(sent); XCTAssertEqual(resent, sent, "the same event: event ID and capture time unchanged")
        XCTAssertEqual((try JSONSerialization.jsonObject(with: XCTUnwrap(resent)) as? [String: Any])?["event_id"] as? String, row.submissionEventID)
        XCTAssertEqual(model.timeline.first?.delivery, .sending)
        try await wait { !model.connected }
        model.beginCentralSession()
        let failed = try XCTUnwrap(model.timeline.first)
        XCTAssertEqual(failed.delivery, .failed); XCTAssertTrue(model.canRetry(failed))
    }

    func testRetiredClientBindingSchedulesReconnectWithoutAButton() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let clock = ManualSleep()
        let model = try DesktopAppModel(desktop: FakeDesktopControl(), storeURL: root, sleep: { try await clock.sleep($0) })
        await accept(model, .active(encryptionActive: true))
        await accept(model, .stopping)
        XCTAssertNil(model.reconnect, "cleanup still owns the connection")
        await accept(model, .stopped(remoteStopConfirmed: true))
        XCTAssertNotNil(model.reconnect, "retiring a binding must not require a manual connect step")
        await accept(model, .active(encryptionActive: true))
    }

    func testRevokedPairingNeverSchedulesARetry() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let clock = ManualSleep()
        let model = try DesktopAppModel(desktop: FakeDesktopControl(), storeURL: root, sleep: { try await clock.sleep($0) })
        await accept(model, .failed(code: "realtime_pairing_revoked"))
        XCTAssertNil(model.reconnect); XCTAssertTrue(clock.delays.isEmpty)
    }

    func testMultipleConnectCallsReuseSingletonCoordinatorAndARTCClient() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.trashItem(at: root, resultingItemURL: nil) }
        let id = "01900000-0000-7000-8000-000000000001"
        let governance = RealtimeWireGovernance(purposeScopes: ["personal_assistant"], consentRecordRefs: [id], policyDecisionRefs: [id], purposeTokenRefs: [id], capabilityGrantRefs: [id])
        let pairing = RealtimeDevicePairing(schema: RealtimeDevicePairing.schema, origin: "https://example.test", deviceID: id,
            userID: "01900000-0000-7000-8000-000000000002", token: "test-pairing-token-00000000", governance: governance,
            media: ["data", "audio", "video"], pairedAt: "2026-10-17T00:00:00Z", deviceType: "mac",
            capabilities: ["display", "speaker", "microphone", "camera", "notifications", "chat_ui", "desktop_tools"])
        let persistence = PairingMemoryPersistence()
        persistence.data = try JSONEncoder().encode(pairing)
        let store = try DesktopPairingStore(pairingStore: persistence, recipientStore: persistence)
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [SingletonConnectURLProtocol.self]
        let session = URLSession(configuration: config)
        defer { session.invalidateAndCancel() }
        let controller = try DesktopPairingController(store: store, session: session)
        let clock = ManualSleep()
        let model = try DesktopAppModel(desktop: FakeDesktopControl(), pairingController: controller, storeURL: root,
                                        sleep: { try await clock.sleep($0) }, hostSideServicesEnabled: false,
                                        bootstrapProvider: FailingBootstrap())
        await model.connect()
        let firstCoordinator = try XCTUnwrap(model.retainedCoordinator)
        let firstRoom = try XCTUnwrap(model.retainedRoom)
        let firstARTC = try XCTUnwrap(model.retainedARTC) as AnyObject
        XCTAssertTrue(model.session === firstCoordinator)

        await model.connect()
        XCTAssertTrue(model.retainedCoordinator === firstCoordinator, "Reconnect must reuse the singleton AssistantSessionCoordinator")
        XCTAssertTrue(model.retainedRoom === firstRoom, "Reconnect must reuse the singleton SystemLiveKitRoomOperator")
        XCTAssertTrue((model.retainedARTC as AnyObject) === firstARTC, "Reconnect must never instantiate a second AliyunARTCCallClient")
        model.reconnect?.cancel()
    }

    func testWakeObserverPersistenceIdempotentActivateAndUnconditionalTermination() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        let suiteName = "test.wake." + UUID().uuidString
        let wakeDefaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
        defer {
            wakeDefaults.removePersistentDomain(forName: suiteName)
            try? FileManager.default.trashItem(at: root, resultingItemURL: nil)
        }
        let id = "01900000-0000-7000-8000-000000000001"
        let governance = RealtimeWireGovernance(purposeScopes: ["personal_assistant"], consentRecordRefs: [id], policyDecisionRefs: [id], purposeTokenRefs: [id], capabilityGrantRefs: [id])
        let pairing = RealtimeDevicePairing(schema: RealtimeDevicePairing.schema, origin: "https://example.test", deviceID: id,
            userID: "01900000-0000-7000-8000-000000000002", token: "test-pairing-token-00000000", governance: governance,
            media: ["data", "audio"], pairedAt: "2026-10-17T00:00:00Z", deviceType: "mac",
            capabilities: ["display", "chat_ui", "desktop_tools", "microphone"])
        let persistence = PairingMemoryPersistence()
        let store = try DesktopPairingStore(pairingStore: persistence, recipientStore: persistence)
        try store.replacePairingData(JSONEncoder().encode(pairing))

        let control = FakeDesktopControl()
        let model = try DesktopAppModel(desktop: control, storeURL: root, hostSideServicesEnabled: false, wakeDefaults: wakeDefaults)
        model.pairing = pairing

        // Single-flight idempotent activate() must not wipe paginated auditEntries on subsequent calls.
        await model.activate()
        XCTAssertTrue(model.hasActivated)
        let paginated = AuditEntry(id: "older-page", at: Date(), tool: "read_text_file", toolClass: "read",
            names: ["notes.md"], count: 1, decision: "allowed", result: "ok", errorCode: nil, undo: nil, undoneAt: nil, reveal: nil)
        model.auditEntries = [paginated]
        await model.activate()
        XCTAssertEqual(model.auditEntries.map(\.id), ["older-page"], "Second activate() must not re-run refreshActivity()")

        let captureLock = NSLock()
        var captureStarts = 0, captureStops = 0
        let bootstrap = DeviceBootstrap(deviceID: id)
        let room = ReconnectRoom()
        let coordinator = AssistantSessionCoordinator(
            bootstrapProvider: bootstrap,
            realtime: LiveKitSessionAdapter(roomOperator: room),
            mediaPermissions: AlwaysAuthorizedPermissions(),
            locationService: DesktopLocationProvider(),
            receipts: AppleReceiptStore(),
            ownerDataPairing: { pairing },
            wakeModelPairingStore: store,
            localWakeCapture: ({ captureLock.withLock { captureStarts += 1 } }, { captureLock.withLock { captureStops += 1 } }),
            careIdentity: { (CentralOwnerDataIdentity.pairing(pairing), id) }
        )
        model.session = coordinator
        try await coordinator.start(AssistantStartIntent(userInitiated: true))

        // clientModelsObserver forwards to applyWakeModel and persists snapshot via authenticated RealtimePairingSessionIdentity.
        let rawBinding = try await bootstrap.centralTransportBinding()
        let binding = try XCTUnwrap(rawBinding)
        let wakeState = AssistantModelSettingsWire.State(
            environment_id: "test-env",
            desired: 3,
            groups: [:],
            client_models: .init(semantics: .committed_startup_snapshot, revision: 3,
                                 roles: [.init(role: "client.apple.wakeword", model_id: "fixture-wake-v1", enabled: true)]),
            integrity: nil
        )
        model.modelSettings.clientModelsObserver?(wakeState, binding)
        try await until { (try? store.loadClientWakeSnapshot())?.modelID == "fixture-wake-v1" }
        XCTAssertEqual(try store.loadClientWakeSnapshot()?.enabled, true)

        // Persisted wakeEnabled restores on attach and prepareForTermination() stops session & Desktop even with nil androidHost.
        wakeDefaults.set(true, forKey: DesktopAppModel.wakeEnabledDefaultsKey)
        await accept(model, .active(encryptionActive: true))
        try await until { captureLock.withLock { captureStarts >= 1 } }
        let armed = await coordinator.presentationSnapshot().media.wakeArmed
        XCTAssertTrue(armed)

        XCTAssertNil(model.androidHost)
        let stopsBeforeQuit = await control.stopCalls
        try await model.prepareForTermination()
        let stopsAfterQuit = await control.stopCalls
        XCTAssertEqual(stopsAfterQuit, stopsBeforeQuit + 1, "prepareForTermination must run Desktop.stop() even without androidHost")
        let finalState = await coordinator.snapshot()
        XCTAssertEqual(finalState, .stopped(remoteStopConfirmed: true))
        let finalArmed = await coordinator.presentationSnapshot().media.wakeArmed
        XCTAssertFalse(finalArmed)
        XCTAssertGreaterThanOrEqual(captureLock.withLock { captureStops }, 1)
    }

    func testUnsatisfiedNetworkPathInterfaceChangeAndSystemWakeTriggerImmediateRecovery() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.trashItem(at: root, resultingItemURL: nil) }
        let id = "01900000-0000-7000-8000-000000000001"
        let pairing = RealtimeDevicePairing(schema: RealtimeDevicePairing.schema, origin: "https://example.test", deviceID: id,
            userID: id, token: "test-pairing-token-00000000", governance: .init(purposeScopes: ["personal_assistant"],
            consentRecordRefs: [id], policyDecisionRefs: [id], purposeTokenRefs: [id], capabilityGrantRefs: [id]),
            media: ["data"], pairedAt: "2026-10-17T00:00:00Z", deviceType: "mac", capabilities: ["display", "chat_ui"])
        let clock = ManualSleep()
        let network = ReconnectNetworkMonitor()
        let workspaceCenter = NotificationCenter()
        let model = try DesktopAppModel(desktop: FakeDesktopControl(), storeURL: root, sleep: { try await clock.sleep($0) },
                                        networkMonitor: network, hostSideServicesEnabled: false, workspaceNotifications: workspaceCenter)
        model.pairing = pairing
        await model.activate()

        let coordinator = AssistantSessionCoordinator(
            bootstrapProvider: ReconnectBootstrap(),
            realtime: LiveKitSessionAdapter(roomOperator: ReconnectRoom()),
            mediaPermissions: AlwaysAuthorizedPermissions(),
            locationService: DesktopLocationProvider(),
            receipts: AppleReceiptStore(),
            ownerDataPairing: { nil },
            localWakeCapture: ({}, {}),
            careIdentity: { nil }
        )
        model.session = coordinator
        await coordinator.setObserver { snapshot in Task { @MainActor in await model.accept(snapshot) } }
        try await coordinator.start(AssistantStartIntent(userInitiated: true))
        try await until { model.connected }

        // 1. Wi-Fi drop (.unsatisfied) forwards to coordinator.handleNetworkPath and immediately drops stale connected state.
        network.send(AssistantNetworkPathState(status: .unsatisfied, isExpensive: false, isConstrained: false, usesWiFi: false, usesCellular: false))
        try await until { !model.connected }
        let afterDrop = await coordinator.snapshot()
        XCTAssertEqual(afterDrop, .stopped(remoteStopConfirmed: true))

        // 2. Active session seeing an interface switch (Wi-Fi -> cellular/hotspot) immediately tears down & schedules fresh reconnect.
        model.reconnect?.cancel()
        try await coordinator.start(AssistantStartIntent(userInitiated: true))
        try await until { model.connected }
        network.send(AssistantNetworkPathState(status: .satisfied, isExpensive: false, isConstrained: false, usesWiFi: true, usesCellular: false))
        try await Task.sleep(for: .milliseconds(20))
        XCTAssertTrue(model.connected)
        network.send(AssistantNetworkPathState(status: .satisfied, isExpensive: true, isConstrained: false, usesWiFi: false, usesCellular: true))
        try await until { !model.connected && model.reconnect != nil }

        // 3. macOS system wake cancels backoff wait immediately.
        let cancelledBeforeWake = clock.cancelled
        workspaceCenter.post(name: NSWorkspace.didWakeNotification, object: nil)
        try await until { clock.cancelled > cancelledBeforeWake }
        model.reconnect?.cancel()
    }

    func testTerminationDuringSuspendedConnectPreventsDeferredRetryAndPostShutdownActivation() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.trashItem(at: root, resultingItemURL: nil) }
        let id = "01900000-0000-7000-8000-000000000001"
        let pairing = RealtimeDevicePairing(schema: RealtimeDevicePairing.schema, origin: "https://example.test", deviceID: id,
            userID: id, token: "test-pairing-token-00000000", governance: .init(purposeScopes: ["personal_assistant"],
            consentRecordRefs: [id], policyDecisionRefs: [id], purposeTokenRefs: [id], capabilityGrantRefs: [id]),
            media: ["data"], pairedAt: "2026-10-17T00:00:00Z", deviceType: "mac", capabilities: ["display", "chat_ui", "desktop_tools"])
        let persistence = PairingMemoryPersistence()
        persistence.data = try JSONEncoder().encode(pairing)
        let store = try DesktopPairingStore(pairingStore: persistence, recipientStore: persistence)
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [CapabilityDeclarationURLProtocol.self]
        let session = URLSession(configuration: config)
        let gate = DispatchSemaphore(value: 0)
        let lock = NSLock()
        var requests = 0
        CapabilityDeclarationURLProtocol.handler = { _ in
            let current = lock.withLock { requests += 1; return requests }
            if current == 1 { gate.wait() }
            throw URLError(.networkConnectionLost)
        }
        defer { gate.signal(); session.invalidateAndCancel(); CapabilityDeclarationURLProtocol.handler = nil }

        let controller = try DesktopPairingController(store: store, session: session)
        let clock = ManualSleep()
        let workspaceCenter = NotificationCenter()
        let model = try DesktopAppModel(desktop: FakeDesktopControl(), pairingController: controller, storeURL: root,
                                        sleep: { try await clock.sleep($0) }, hostSideServicesEnabled: false,
                                        workspaceNotifications: workspaceCenter)
        let connecting = Task { await model.connect() }
        try await until { lock.withLock { requests == 1 } }

        let terminating = Task { try await model.prepareForTermination() }
        try await Task.sleep(for: .milliseconds(30))
        gate.signal()
        await connecting.value
        try await terminating.value

        await model.activate()
        await model.connect()
        workspaceCenter.post(name: NSWorkspace.didWakeNotification, object: nil)
        try await Task.sleep(for: .milliseconds(50))

        XCTAssertEqual(lock.withLock { requests }, 1, "Interrupted connect() defer and post-termination triggers must never start a new connection")
        XCTAssertNil(model.reconnect)
        XCTAssertFalse(model.connected)
    }

    func testNetworkObservationForwardsUnsatisfiedPathImmediatelyWhileReconnectIsStalled() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.trashItem(at: root, resultingItemURL: nil) }
        let id = "01900000-0000-7000-8000-000000000001"
        let pairing = RealtimeDevicePairing(schema: RealtimeDevicePairing.schema, origin: "https://example.test", deviceID: id,
            userID: id, token: "test-pairing-token-00000000", governance: .init(purposeScopes: ["personal_assistant"],
            consentRecordRefs: [id], policyDecisionRefs: [id], purposeTokenRefs: [id], capabilityGrantRefs: [id]),
            media: ["data"], pairedAt: "2026-10-17T00:00:00Z", deviceType: "mac", capabilities: ["display", "chat_ui", "desktop_tools"])
        let persistence = PairingMemoryPersistence()
        persistence.data = try JSONEncoder().encode(pairing)
        let store = try DesktopPairingStore(pairingStore: persistence, recipientStore: persistence)
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [CapabilityDeclarationURLProtocol.self]
        let session = URLSession(configuration: config)
        let stallGate = DispatchSemaphore(value: 0)
        let lock = NSLock()
        var requests = 0
        CapabilityDeclarationURLProtocol.handler = { _ in
            let current = lock.withLock { requests += 1; return requests }
            if current == 2 { stallGate.wait() }
            throw URLError(.networkConnectionLost)
        }
        defer { stallGate.signal(); session.invalidateAndCancel(); CapabilityDeclarationURLProtocol.handler = nil }

        let controller = try DesktopPairingController(store: store, session: session)
        let clock = ManualSleep()
        let network = ReconnectNetworkMonitor()
        let model = try DesktopAppModel(desktop: FakeDesktopControl(), pairingController: controller, storeURL: root,
                                        sleep: { try await clock.sleep($0) }, networkMonitor: network, hostSideServicesEnabled: false)
        await model.activate()
        try await until { lock.withLock { requests == 1 } && model.reconnect != nil }

        // Attach a live coordinator whose network loss must be detected even while request #2 is stalled in HTTP.
        let coordinator = AssistantSessionCoordinator(
            bootstrapProvider: ReconnectBootstrap(),
            realtime: LiveKitSessionAdapter(roomOperator: ReconnectRoom()),
            mediaPermissions: AlwaysAuthorizedPermissions(),
            locationService: DesktopLocationProvider(),
            receipts: AppleReceiptStore(),
            contactsSync: AssistantContactsSync(source: AlwaysAuthorizedPermissions()),
            ownerDataPairing: { nil },
            localWakeCapture: ({}, {}),
            careIdentity: { nil }
        )
        try await coordinator.start(AssistantStartIntent(userInitiated: true))
        let activeBefore = await coordinator.snapshot()
        XCTAssertEqual(activeBefore, .active(encryptionActive: true))
        model.session = coordinator

        // Restore network -> triggers request #2, which stalls inside declareCapabilities() without returning.
        network.send(AssistantNetworkPathState(status: .satisfied, isExpensive: false, isConstrained: false, usesWiFi: true, usesCellular: false))
        try await until { lock.withLock { requests == 2 } }

        // While request #2 is STILL stalled on stallGate, emit .unsatisfied and assert coordinator receives it immediately!
        network.send(AssistantNetworkPathState(status: .unsatisfied, isExpensive: false, isConstrained: false, usesWiFi: false, usesCellular: false))
        for _ in 0..<200 {
            if await coordinator.snapshot() == .stopped(remoteStopConfirmed: true) { break }
            try await Task.sleep(for: .milliseconds(5))
        }
        let afterDropWhileStalled = await coordinator.snapshot()
        XCTAssertEqual(afterDropWhileStalled, .stopped(remoteStopConfirmed: true),
                       "networkObservation must forward .unsatisfied without waiting for stalled connect()")

        stallGate.signal()
        try await model.prepareForTermination()
    }
}

private struct AlwaysAuthorizedPermissions: MediaPermissionProviding, AssistantContactsReading {
    func requestAccess() async throws { throw AssistantContactsFailure.permission }
    func snapshot() async throws -> AssistantContactsSnapshot { throw AssistantContactsFailure.permission }
    func snapshot() async -> AssistantMediaPermissionSnapshot {
        AssistantMediaPermissionSnapshot(camera: .authorized, microphone: .authorized)
    }
    func authorize(source: AssistantMediaSource, userInitiated: Bool) async throws -> AssistantPermissionStatus {
        .authorized
    }
}

private actor FailingBootstrap: AssistantBootstrapProviding {
    func bootstrap(for intent: AssistantStartIntent) async throws -> AssistantConnectionDetails {
        throw URLError(.cannotConnectToHost)
    }
    func centralTransportBinding() async throws -> CentralTransportBinding? { nil }
    func stop(_ context: AssistantStopContext) async throws -> AssistantRemoteStopResult {
        AssistantRemoteStopResult(confirmed: true, opaqueReference: nil)
    }
}

private actor DeviceBootstrap: AssistantBootstrapProviding {
    let deviceID: String
    init(deviceID: String) { self.deviceID = deviceID }
    func bootstrap(for intent: AssistantStartIntent) async throws -> AssistantConnectionDetails {
        AssistantConnectionDetails(serverURL: URL(string: "wss://example.test")!, roomName: "room", participantToken: "fixture",
            capabilities: AssistantMediaCapabilities(publishableSources: [.microphone], canPublishData: true))
    }
    func centralTransportBinding() async throws -> CentralTransportBinding? {
        CentralTransportBinding(sessionID: "session", deviceID: deviceID, connectionEpoch: "1",
            expectedGatewayIdentity: "gateway", maxPacketBytes: 12_288, deviceClass: "mac")
    }
    func stop(_ context: AssistantStopContext) async throws -> AssistantRemoteStopResult {
        AssistantRemoteStopResult(confirmed: true, opaqueReference: nil)
    }
}

private final class SingletonConnectURLProtocol: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        if request.url?.path == "/v1/terminals/capabilities" {
            let id = "01900000-0000-7000-8000-000000000001"
            let governance = RealtimeWireGovernance(purposeScopes: ["personal_assistant"], consentRecordRefs: [id], policyDecisionRefs: [id], purposeTokenRefs: [id], capabilityGrantRefs: [id])
            let body = (try? JSONSerialization.data(withJSONObject: [
                "governance": governance.wireObject,
                "media": ["data", "audio", "video"],
                "capabilities": ["display", "speaker", "microphone", "camera", "notifications", "chat_ui", "desktop_tools"]
            ])) ?? Data()
            client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: body)
            client?.urlProtocolDidFinishLoading(self)
        } else {
            client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: 503, httpVersion: nil, headerFields: nil)!, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: Data("{}".utf8))
            client?.urlProtocolDidFinishLoading(self)
        }
    }
    override func stopLoading() {}
}

actor ReconnectRoom: LiveKitRoomOperating {
    private var events: (@Sendable (AssistantRealtimeEvent) -> Void)?
    private var fails = false
    func failNextConnect() { fails = true }
    func connect(_ request: AssistantRealtimeConnectRequest, attemptID: UInt64,
                 events: @escaping @Sendable (AssistantRealtimeEvent) -> Void) async throws {
        if fails { fails = false; throw URLError(.networkConnectionLost) }
        self.events = events
        let ready = try JSONSerialization.data(withJSONObject: ["schema_version": AssistantCentralTextWire.schema,
            "session_id": request.centralBinding!.sessionID, "operation": "ready"])
        events(.centralText(try AssistantCentralTextWire.decode(ready)))
        events(.connected); events(.encryptionActive)
    }
    func emit(_ event: AssistantRealtimeEvent) { events?(event) }
    func setMedia(source: AssistantMediaSource, enabled: Bool, userInitiated: Bool, keepPublished: Bool, attemptID: UInt64) async throws {}
    func currentDataBinding(attemptID: UInt64) async throws -> AssistantLiveKitDataBinding { throw LiveKitSessionError.notConnected }
    func publishData(_ data: Data, binding: AssistantLiveKitDataBinding, attemptID: UInt64) async throws {}
    private(set) var submits: [Data] = []
    func publishTextData(_ data: Data, binding: CentralTransportBinding?, attemptID: UInt64) async throws {
        if (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["operation"] as? String == "submit" { submits.append(data) }
    }
    func stop(attemptID: UInt64) async { events = nil }
}

actor ReconnectBootstrap: AssistantBootstrapProviding {
    private let sources: Set<AssistantMediaSource>
    init(sources: Set<AssistantMediaSource> = []) { self.sources = sources }
    private(set) var starts = 0
    func bootstrap(for intent: AssistantStartIntent) async throws -> AssistantConnectionDetails {
        starts += 1
        return AssistantConnectionDetails(serverURL: URL(string: "wss://example.test")!, roomName: "room", participantToken: "fixture",
            capabilities: AssistantMediaCapabilities(publishableSources: sources, canPublishData: true))
    }
    func centralTransportBinding() async throws -> CentralTransportBinding? {
        CentralTransportBinding(sessionID: "session", deviceID: "mac", connectionEpoch: "1",
            expectedGatewayIdentity: "gateway", maxPacketBytes: 12_288, deviceClass: "mac", callRejoinWindowS: sources.contains(.microphone) ? 120 : nil)
    }
    func stop(_ context: AssistantStopContext) async throws -> AssistantRemoteStopResult {
        AssistantRemoteStopResult(confirmed: true, opaqueReference: nil)
    }
}

private final class ReconnectNetworkMonitor: AssistantNetworkPathMonitoring, @unchecked Sendable {
    private let source = AsyncStream<AssistantNetworkPathState>.makeStream()
    func updates() -> AsyncStream<AssistantNetworkPathState> { source.stream }
    func cancel() { source.continuation.finish() }
    func send(_ path: AssistantNetworkPathState) { source.continuation.yield(path) }
}

private struct SFUFixture: Decodable {
    let url: URL
    let token: String
    let key: Data
    let gatewayIdentity: String
    let root: String
    let roomName: String
}

private struct SFUEncryptionProvider: LiveKitEncryptionOptionsProviding {
    let key: Data
    func makeEncryptionOptions(for request: AssistantRealtimeConnectRequest) async throws -> EncryptionOptions {
        let provider = BaseKeyProvider(isSharedKey: true)
        provider.setKey(keyData: key)
        return EncryptionOptions(keyProvider: provider, encryptionType: .gcm)
    }
}

/// Exercise the real incoming transport and Desktop authority while recording outbound frames locally.
private final class RotationWire: DesktopTransport, @unchecked Sendable {
    let auditDeviceID: String? = "mac-rotation-fixture"
    let wire: DesktopSessionTransport
    let response: @Sendable ([String: Any]) -> Void
    init(wire: DesktopSessionTransport, response: @escaping @Sendable ([String: Any]) -> Void) {
        self.wire = wire; self.response = response
    }
    func frames() -> AsyncStream<DesktopFrame> { wire.frames() }
    func downloads() -> AsyncStream<DesktopIncomingFile> { wire.downloads() }
    func onReset(_ handler: @escaping @Sendable () -> Void) { wire.onReset(handler) }
    func send(_ frame: Data) async throws { response(try JSONSerialization.jsonObject(with: frame) as! [String: Any]) }
    func upload(file: URL, attributes: [String: String]) async throws { throw DesktopError.unavailable }
}
