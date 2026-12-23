import DesktopKit
import XCTest

@MainActor final class DesktopSkyHarnessIntegrationTests: XCTestCase {
    func testSilentSessionControlAndDuplexAudio() async throws {
        let root = URL(fileURLWithPath: "/tmp").appendingPathComponent(UUID().uuidString)
        let config = DesktopSilentTestConfig(socketPath: root.appendingPathComponent("control.sock").path, outDir: root)
        try config.prepare(root)
        defer { try? FileManager.default.trashItem(at: root, resultingItemURL: nil) }
        let bridge = DesktopSilentAudioBridge(outDir: root) { _ in }
        let model = try DesktopAppModel(desktop: FakeDesktopControl(), storeURL: config.store,
                                        hostSideServicesEnabled: false, silentAudioBridge: bridge)
        let server = DesktopSilentTestHarness(config: config, model: model, bridge: bridge) {}
        try server.start()
        defer { server.stop() }
        let response = try await Task.detached {
            try AndroidControlSocket.request(#"{"op":"sky_harness_status"}"#, directory: root)
        }.value
        let reply = try XCTUnwrap(JSONSerialization.jsonObject(with: response) as? [String: Any])
        XCTAssertEqual((reply["status"] as? [String: Any])?["active"] as? Bool, false)
        let clip = root.appendingPathComponent("fixture.s16le")
        try Data([1, 0, 2, 0]).write(to: clip)
        _ = try bridge.injectPCM(fileURL: clip)
        let port = bridge.skyAudio
        var packets = await port.start().makeAsyncIterator()
        let first = await packets.next()
        XCTAssertEqual(first?.prefix(4), Data([1, 0, 2, 0]))
        try await port.playPCM16(Data([3, 0]), sampleRate: 24000)
        await port.stop()
        bridge.finalize()
        XCTAssertEqual(try Data(contentsOf: root.appendingPathComponent("remote-audio.wav")).suffix(4), Data([3, 0, 3, 0]))
    }

    func testCallFloorReturnsOnlyToSameLiveCall() async throws {
        let coordinator = AssistantSessionCoordinator(bootstrapProvider: ReconnectBootstrap(sources: [.microphone]),
            realtime: LiveKitSessionAdapter(roomOperator: ReconnectRoom()), mediaPermissions: SilentPermission(),
            locationService: DesktopLocationProvider(), receipts: AppleReceiptStore(), ownerDataPairing: { nil },
            localWakeCapture: ({}, {}), careIdentity: { nil }, microphoneMode: { _ in nil })
        let engine = DesktopCallEngine(coordinator: coordinator, silentAudioMode: true)
        let floor = DesktopSkyFloor()
        floor.engine = engine
        _ = try await coordinator.startCall(video: false)
        let call = await coordinator.centralTextSnapshot().call
        let id = try XCTUnwrap(call.id)
        try await floor.setSkyMuted(true, callID: id)
        try await floor.setSkyMuted(false, callID: "another-call")
        let muted = await coordinator.presentationSnapshot()
        XCTAssertEqual(muted.media.callMicrophone, .off)
        try await floor.setSkyMuted(false, callID: id)
        let restored = await coordinator.presentationSnapshot()
        XCTAssertEqual(restored.media.callMicrophone, .on)
        _ = await engine.stop()
    }
}

private struct SilentPermission: MediaPermissionProviding {
    func snapshot() async -> AssistantMediaPermissionSnapshot { .init(camera: .unavailable, microphone: .authorized) }
    func authorize(source: AssistantMediaSource, userInitiated: Bool) async throws -> AssistantPermissionStatus { .authorized }
}
