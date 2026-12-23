import DesktopKit
import XCTest

@MainActor final class DesktopSilentTestHarnessTests: XCTestCase {
    private let root = URL(fileURLWithPath: "/tmp", isDirectory: true).appendingPathComponent(UUID().uuidString, isDirectory: true)
    private var config: DesktopSilentTestConfig {
        DesktopSilentTestConfig(socketPath: root.appendingPathComponent("control.sock").path, outDir: root)
    }
    private func bridge() throws -> DesktopSilentAudioBridge {
        let log = try SilentTestEvents(config: config)
        addTeardownBlock { [root] in try FileManager.default.trashItem(at: root, resultingItemURL: nil) }
        return DesktopSilentAudioBridge(outDir: root) { log.append($0) }
    }
    private func events() throws -> [[String: Any]] {
        try Data(contentsOf: root.appendingPathComponent("events.jsonl")).split(separator: 10).map {
            try XCTUnwrap(JSONSerialization.jsonObject(with: Data($0)) as? [String: Any])
        }
    }

    func testCaptureOverwritesMicAcrossClipsAndClear() throws {
        let audio = try bridge()
        let raw = root.appendingPathComponent("voice.s16le"), wav = root.appendingPathComponent("voice.wav")
        try [Int16(-3000), 3000].withUnsafeBytes { try Data($0).write(to: raw) }
        var stereo = Data("RIFF".utf8)
        stereo.append(contentsOf: [54,0,0,0])
        stereo.append(contentsOf: "WAVEfmt ".utf8)
        stereo.append(contentsOf: [16,0,0,0,1,0,2,0,128,62,0,0,0,250,0,0,4,0,16,0])
        stereo.append(contentsOf: "JUNK".utf8)
        stereo.append(contentsOf: [2,0,0,0,1,2])
        stereo.append(contentsOf: "data".utf8)
        stereo.append(contentsOf: [8,0,0,0,0,0,112,23,144,232,0,0])
        try stereo.write(to: wav)
        _ = try audio.injectPCM(fileURL: raw)
        _ = try audio.injectPCM(fileURL: wav)
        var left = [Float](repeating: 99, count: 15), right = left
        left.withUnsafeMutableBufferPointer { l in
            right.withUnsafeMutableBufferPointer { r in
                audio.processCapture(channels: [l.baseAddress!, r.baseAddress!], frames: 2, sampleRate: 48000)
                audio.processCapture(channels: [l.baseAddress! + 2, r.baseAddress! + 2], frames: 13, sampleRate: 48000)
            }
        }
        XCTAssertEqual(left, [-3000,-1000,1000,3000,3000,3000,3000,1000,-1000,-3000,-3000,-3000,0,0,0])
        XCTAssertEqual(right, left)
        _ = try audio.injectPCM(fileURL: wav)
        XCTAssertEqual(audio.clearQueue(), 2)
        left.withUnsafeMutableBufferPointer { audio.processCapture(channels: [$0.baseAddress!], frames: 15, sampleRate: 48000) }
        XCTAssertTrue(left.allSatisfy { $0 == 0 })
        audio.finalize()
        XCTAssertEqual(try events().compactMap { $0["event"] as? String }, ["audio_inject_drained"])
    }

    func testDownlinkAndLocalSoundsStaySilentButAreRecorded() throws {
        let audio = try bridge()
        var a: [Float] = [-40000, 500.9, 40000], b: [Float] = [1,2,3]
        a.withUnsafeMutableBufferPointer { left in
            b.withUnsafeMutableBufferPointer { right in
                audio.processRender(channels: [left.baseAddress!, right.baseAddress!], frames: 3, sampleRate: 48000)
            }
        }
        XCTAssertTrue((a + b).allSatisfy { $0 == 0 })
        var quiet = [Float](repeating: 0, count: 38400)
        quiet.withUnsafeMutableBufferPointer { audio.processRender(channels: [$0.baseAddress!], frames: $0.count, sampleRate: 48000) }
        audio.finalize(); audio.finalize()
        let file = root.appendingPathComponent("remote-audio.wav")
        let data = try Data(contentsOf: file)
        XCTAssertEqual(data.prefix(4), Data("RIFF".utf8))
        XCTAssertEqual(data[8..<16], Data("WAVEfmt ".utf8))
        XCTAssertEqual(data[20..<24], Data([1,0,1,0]))
        XCTAssertEqual(data[34..<36], Data([16,0]))
        XCTAssertEqual(data[44..<50], Data([0,128,244,1,255,127]))
        XCTAssertEqual(data.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: 4, as: UInt32.self) }, 76842)
        XCTAssertEqual(data.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: 40, as: UInt32.self) }, 76806)
        audio.ringback.start(); audio.ringback.start(); audio.ringback.stop(); audio.ringback.stop()
        audio.recordCentralVoiceFile(file)
        let log = try events()
        XCTAssertEqual(log.compactMap { $0["event"] as? String }, ["remote_audio_start", "remote_audio_stop", "ringback", "ringback", "central_voice"])
        XCTAssertEqual(log.compactMap { $0["active"] as? Bool }, [true, false])
        XCTAssertEqual(try Data(contentsOf: root.appendingPathComponent("central-voice-1.wav")), data)
    }

    func testIsolatedActivationAndShutdown() async throws {
        let audio = try bridge(), desktop = FakeDesktopControl()
        try config.prepare(config.store)
        let inbox = config.store.appendingPathComponent("wechat-preview.json")
        let preview = try DesktopWeChatPreview(file: inbox)
        try await preview.configure(enabled: true, names: "fixture", owner: "test")
        let original = try Data(contentsOf: inbox)
        let model = try DesktopAppModel(desktop: desktop, storeURL: config.store, ownerSSH: DesktopOwnerSSH(directory: root),
                                       hostSideServicesEnabled: false, silentAudioBridge: audio)
        await model.activate()
        XCTAssertNil(model.sshAuditURL)
        XCTAssertNil(model.androidHost)
        await model.shutdownSilentTestSession()
        let stops = await desktop.stopCalls
        XCTAssertEqual(stops, 1)
        XCTAssertFalse(model.wechatPreview.policy.enabled)
        XCTAssertEqual(try Data(contentsOf: inbox), original)
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: config.store.path), ["wechat-preview.json"])
        try await model.wechatPreview.configure(enabled: false, names: "", owner: "test")
        XCTAssertNotEqual(try Data(contentsOf: inbox), original)
    }

    func testSocketRoundTripsAndQuitAcknowledgement() async throws {
        let audio = try bridge()
        let model = try DesktopAppModel(desktop: FakeDesktopControl(), storeURL: config.store, hostSideServicesEnabled: false, silentAudioBridge: audio)
        let quit = expectation(description: "quit")
        let server = DesktopSilentTestHarness(config: config, model: model, bridge: audio) { quit.fulfill() }
        try server.start()
        defer { server.stop() }
        let mode = try FileManager.default.attributesOfItem(atPath: config.socketPath)[.posixPermissions] as? Int
        XCTAssertEqual(mode, 0o600)
        let path = root.appendingPathComponent("voice.s16le")
        try Data(count: 320).write(to: path)
        let replies = try await Task.detached { [root] in
            let request = [#"{"op":"status"}"#, #"{"op":"audio.inject","path":"\#(path.path)"}"#,
                           #"{"op":"audio.clear"}"#, "{", #"{"op":"bad"}"#, #"{"op":"call.start"}"#, #"{"op":"quit"}"#]
            return try AndroidControlSocket.request(request.joined(separator: "\n"), directory: root)
        }.value
        let rows = try replies.split(separator: 10).map { try XCTUnwrap(JSONSerialization.jsonObject(with: Data($0)) as? [String: Any]) }
        guard rows.count == 7 else { return XCTFail("Received \(rows.count) replies") }
        XCTAssertEqual(rows[0]["host_side_services_enabled"] as? Bool, false)
        XCTAssertEqual(rows[1]["queued_ms"] as? Int, 10)
        XCTAssertEqual(rows[2]["cleared_samples"] as? Int, 160)
        XCTAssertEqual(rows.compactMap { $0["error_code"] as? String }, ["INVALID_JSON", "UNKNOWN_OP", "NOT_CONNECTED"])
        XCTAssertEqual(rows.last?["op"] as? String, "quit")
        await fulfillment(of: [quit], timeout: 2)
        XCTAssertFalse(FileManager.default.fileExists(atPath: config.socketPath))
    }

    func testNormalLaunchRequiresBothAbsolutePathsToOptIn() throws {
        for args in [[], ["--silent-test-out", root.path], ["--silent-test-socket", config.socketPath],
                     ["--silent-test-out", "relative", "--silent-test-socket", config.socketPath]] {
            XCTAssertNil(DesktopSilentTestConfig.fromArguments(args))
        }
        XCTAssertEqual(DesktopSilentTestConfig.fromArguments(["--silent-test-out", root.path, "--silent-test-socket", config.socketPath]), config)
        XCTAssertFalse(DesktopSilentTestHarness.hasOtherRunningInstance(bundleIdentifier: nil))
        let model = try DesktopAppModel(desktop: FakeDesktopControl(), storeURL: config.store)
        XCTAssertTrue(model.hostSideServicesEnabled)
        let coordinator = AssistantSessionCoordinator(bootstrapProvider: ReconnectBootstrap(), realtime: LiveKitSessionAdapter(roomOperator: ReconnectRoom()),
            mediaPermissions: DesktopMediaPermissionProvider(), locationService: DesktopLocationProvider(), receipts: AppleReceiptStore())
        XCTAssertFalse(DesktopCallEngine(coordinator: coordinator).silentAudioMode)
    }
}
