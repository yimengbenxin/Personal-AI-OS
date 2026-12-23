import AVFoundation
import XCTest
import MCP
import Network
import os
@testable import DesktopKit

final class SkyHarnessTests: XCTestCase {
    func testGridHeartbeatAndBurstEdges() throws {
        var pacer = SkyFramePacer()
        let a = Data([1]), b = Data([2])
        let live = SkyFramePacer.Command.appendAudio(Data(count: 640))
        let carrier = SkyFramePacer.Command.appendAudio(Data(count: 16000))
        XCTAssertEqual(pacer.live([a], at: 0), [.drop("audio_not_started")])
        XCTAssertFalse(pacer.heartbeat(at: 0).isEmpty)
        XCTAssertEqual(pacer.live([a, Data([3]), b], at: 0), [live, .appendImage(a), live, .appendImage(b)])
        XCTAssertTrue(pacer.live([b], at: 0.49).isEmpty)
        XCTAssertEqual(pacer.live([a], at: 0.5), [live, .appendImage(a)])
        XCTAssertEqual(pacer.live([Data(count: 190001)], at: 1), [.drop("invalid_frame")])
        XCTAssertTrue(pacer.heartbeat(at: 29).isEmpty)
        XCTAssertFalse(pacer.heartbeat(at: 30).isEmpty)
        var fresh = SkyFramePacer()
        XCTAssertThrowsError(try fresh.steerBlock(Data(), at: 0)) { XCTAssertEqual($0 as? SkyFailure, .capture) }
        XCTAssertThrowsError(try fresh.steerBlock(Data(count: 190001), at: 0)) { XCTAssertEqual($0 as? SkyFailure, .capture) }
        XCTAssertEqual(try fresh.steerBlock(a, at: 1), [carrier, .appendImage(a), carrier])
        XCTAssertTrue(fresh.live([b], at: 1.49).isEmpty)
        XCTAssertEqual(fresh.live([b], at: 1.5), [live, .appendImage(b)])
        XCTAssertThrowsError(try pacer.actionBlock(b, at: 30)) { XCTAssertEqual($0 as? SkyFailure, .invalid) }
        pacer.beginBlock()
        XCTAssertThrowsError(try pacer.actionBlock(Data(count: 190001), at: 30)) {
            XCTAssertEqual($0 as? SkyFailure, .capture)
        }
        XCTAssertTrue(pacer.audio(a, at: 30.5).isEmpty)
        XCTAssertTrue(pacer.live([a], at: 31).isEmpty)
        XCTAssertEqual(try pacer.actionBlock(b, at: 32),
                       [.appendAudio(a + Data(count: 15999)), .appendImage(b), carrier])
        XCTAssertEqual(pacer.live([b], at: 32.5), [live, .appendImage(b)])
        pacer.beginBlock()
        XCTAssertEqual(pacer.audio(b + Data(count: 16000), at: 33), [.appendAudio(b)])
        var fast = SkyFramePacer(policy: .init(fps: 10))
        _ = fast.heartbeat(at: 1)
        _ = fast.live([a], at: 1)
        XCTAssertTrue(fast.live([b], at: 1.24).isEmpty)
        XCTAssertEqual(fast.live([b], at: 1.25), [live, .appendImage(b)])
    }

    func testAudioAdmissionAndSilentDuplex() async throws {
        let native = NativeAVAudioIOAdapter(authorized: { false })
        do { _ = try await native.start(); XCTFail() } catch { XCTAssertEqual(error as? SkyFailure, .mic) }
        do { try await native.playPCM16(Data([1, 2]), sampleRate: 24000); XCTFail() }
        catch { XCTAssertEqual(error as? SkyFailure, .audio) }
        let rendered = expectation(description: "silent output")
        let silent = SilentSkyAudioIOAdapter(capture: { Data([1, 2]) }, render: {
            XCTAssertEqual($0, Data([3, 4])); rendered.fulfill()
        })
        var input = await silent.start().makeAsyncIterator()
        let packet = await input.next()
        XCTAssertEqual(packet, Data([1, 2]))
        try await silent.playPCM16(Data([3, 4]), sampleRate: 24000)
        await silent.interruptPlayback()
        await silent.stop()
        await fulfillment(of: [rendered], timeout: 2)
    }

    private let launch: Value = [
        "schema": "paios.sky_harness.launch.v1", "harness_session_id": "test", "goal": "edit slides",
        "principal_id": "owner", "device_id": "regression-synthetic-mac", "conversation_session_id": "chat",
        "run_id": "run", "context_summary": "slides", "target_app": "slides.app", "livekit_context": .null,
        "model_grant": ["provider": "dashscope", "model": "omni", "voice": "voice", "dialect": "zh",
                        "realtime_url": "wss://example.invalid", "ephemeral_token": "synthetic-grant",
                        "expires_at": "2099-01-01T00:00:00.000Z"],
        "l5_sync": ["event_endpoint": "/v1/sky-harness/events", "media_chunk_endpoint": "/v1/media/chunks",
                    "harness_session_id": "test", "conversation_session_id": "chat"]
    ]

    private func launchContract() throws -> SkyHarnessLaunchContract {
        try JSONDecoder().decode(SkyHarnessLaunchContract.self, from: JSONEncoder().encode(launch))
    }

    func testFlashVisionWireAndToolPrecedence() async throws {
        let flash = QwenFlashVisionAdapter { post in
            let url = try XCTUnwrap(post.url)
            XCTAssertEqual(url.absoluteString, "https://example.invalid/compatible-mode/v1/chat/completions")
            XCTAssertEqual(post.httpMethod, "POST")
            XCTAssertEqual(post.timeoutInterval, 25)
            XCTAssertTrue(post.value(forHTTPHeaderField: "Authorization") == "Bearer synthetic-grant")
            let body = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(post.httpBody)) as? NSDictionary)
            XCTAssertEqual(body["model"] as? String, "qwen3.8-flash")
            XCTAssertEqual(body["temperature"] as? Int, 0)
            XCTAssertEqual(body["max_tokens"] as? Int, 512)
            XCTAssertEqual(body["enable_thinking"] as? Bool, true)
            XCTAssertEqual(body["thinking_budget"] as? Int, 64)
            let tool = try XCTUnwrap((body["tools"] as? [NSDictionary])?.first)
            XCTAssertEqual(tool["type"] as? String, "function")
            XCTAssertEqual(tool.value(forKeyPath: "function.name") as? String, "desktop_action")
            XCTAssertEqual(tool.value(forKeyPath: "function.parameters") as? NSDictionary,
                           SkyDesktopAction.toolSchema["parameters"] as? NSDictionary)
            let messages = try XCTUnwrap(body["messages"] as? [NSDictionary])
            XCTAssertEqual(messages.compactMap { $0["role"] as? String }, ["system", "user", "user"])
            let parts = messages.compactMap { $0["content"] as? [NSDictionary] }
            XCTAssertEqual(parts.prefix(2).compactMap { $0.first?["text"] as? String }, ["policy", "CONFIRMED_HISTORY\nUser: go"])
            XCTAssertEqual(parts.prefix(2).compactMap { $0.first?.value(forKeyPath: "cache_control.type") as? String },
                           ["ephemeral", "ephemeral"])
            XCTAssertEqual(parts.last?.last?.value(forKeyPath: "image_url.url") as? String, "data:image/jpeg;base64,AQ==")
            let toolCall = #"{"content":"step","tool_calls":[{"id":"a","function":{"name":"desktop_action","arguments":"{}"}}]}"#
            let message = parts.last?.first?["text"] as? String == "go" ? toolCall : #"{"content":"done"}"#
            let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
            return (Data(#"{"choices":[{"message":\#(message)}]}"#.utf8), response)
        }
        try await flash.configure(launchContract(), token: "synthetic-grant")
        for prompt in ["go", "finish"] {
            let result = try await flash.infer(.init(instructions: "policy", history: ["User: go"], prompt: prompt, jpeg: Data([1])))
            switch (prompt, result) {
            case ("go", .action("a", "{}", "step")), ("finish", .transcript("done")): break
            default: XCTFail("Unexpected vision reply")
            }
        }
        await flash.close()
    }

    func testOverlappingVisionFramesHaveOnlyOneWinner() async throws {
        let tracks = SkyTracks()
        let vision = SkyVisionScheduler(transport: tracks)
        var events = try await vision.connect(launchContract(), token: "").makeAsyncIterator()
        var turns = tracks.turns.stream.makeAsyncIterator()
        await vision.steer("go", frame: Data([1]))
        guard let (_, first) = await turns.next() else { return XCTFail() }
        await vision.onLiveFrame(Data([1]))
        await vision.onLiveFrame(Data([2]))
        guard let (changed, second) = await turns.next() else { return XCTFail() }
        XCTAssertEqual(changed.jpeg, Data([2]))
        let click = #"{"tool":"click","target":{"bundle_id":"app","x":10,"y":20}}"#
        second.resume(returning: .action(callID: "new", arguments: click, text: "step"))
        guard case .transcript("step") = await events.next(), case .action("new", _) = await events.next() else {
            return XCTFail("Missing winning action")
        }
        first.resume(returning: .action(callID: "stale", arguments: click, text: nil))
        await vision.onLiveFrame(Data([3]))
        let record = SkyHarnessActionRecord(tool: "click", target: "app", outcome: .ok, detail: nil)
        await vision.answer("new", record: record, frame: Data([4]))
        guard let (after, reply) = await turns.next() else { return XCTFail() }
        XCTAssertEqual(after.jpeg, Data([4]))
        XCTAssertEqual(after.prompt, SkyDesktopAction.postActionCue)
        XCTAssertTrue(after.history.contains("Assistant: step"))
        XCTAssertEqual(after.history.last, "[action] click(app @10,20) -> ok")
        reply.resume(returning: .transcript("done"))
        guard case .transcript("done") = await events.next() else { return XCTFail("Duplicate action") }
        await vision.close()
    }

    func testVisionCorrectsOnceAndStopsAfterThreeTransportErrors() async throws {
        let tracks = SkyTracks()
        let vision = SkyVisionScheduler(transport: tracks)
        var turns = tracks.turns.stream.makeAsyncIterator()
        var events = try await vision.connect(launchContract(), token: "").makeAsyncIterator()
        await vision.steer("go", frame: Data([1]))
        for attempt in 1...2 {
            guard let (request, reply) = await turns.next() else { return XCTFail() }
            if attempt == 2 { XCTAssertTrue(request.history.last?.contains("desktop_action") == true) }
            reply.resume(returning: .action(callID: "invalid", arguments: "{}", text: nil))
        }
        guard case .failed = await events.next() else { return XCTFail("Unbounded decode correction") }
        await vision.close()

        events = try await vision.connect(launchContract(), token: "").makeAsyncIterator()
        let ticks = Task {
            for frame in UInt8(1)...255 {
                await vision.onLiveFrame(Data([frame]))
                try await Task.sleep(for: .milliseconds(10))
            }
        }
        defer { ticks.cancel() }
        for _ in 1...3 {
            guard let (_, reply) = await turns.next() else { return XCTFail() }
            reply.resume(throwing: SkyFailure.realtime)
        }
        guard case .failed = await events.next() else { return XCTFail("Missing terminal error") }
        await vision.close()
    }

    private func checkSocket(
        _ expected: [String],
        receive: @escaping (Int, NSDictionary, (String) -> Void) -> Void,
        client: @escaping (DashScopeRealtimeWS) async throws -> Void
    ) async throws {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        let options = NWProtocolWebSocket.Options()
        options.autoReplyPing = true
        parameters.defaultProtocolStack.applicationProtocols.insert(options, at: 0)
        let listener = try NWListener(using: parameters)
        defer { listener.cancel() }
        let ready = expectation(description: "loopback"), received = expectation(description: "wire order")
        listener.stateUpdateHandler = { if case .ready = $0 { ready.fulfill() } }
        listener.newConnectionHandler = { peer in
            peer.start(queue: .global())
            func send(_ text: String) {
                let context = NWConnection.ContentContext(identifier: "text",
                    metadata: [NWProtocolWebSocket.Metadata(opcode: .text)])
                peer.send(content: Data(text.utf8), contentContext: context, isComplete: true, completion: .idempotent)
            }
            func next(_ index: Int) {
                peer.receiveMessage { data, _, _, _ in
                    guard let data, let json = try? JSONSerialization.jsonObject(with: data) as? NSDictionary else {
                        return XCTFail("Missing wire event \(index)")
                    }
                    XCTAssertEqual(json["type"] as? String, expected[index])
                    if index == 0 { XCTAssertFalse(data.contains(Data("synthetic-grant".utf8))) }
                    receive(index, json, send)
                    if index + 1 == expected.count { received.fulfill() }
                    else { next(index + 1) }
                }
            }
            next(0)
        }
        listener.start(queue: .global())
        await fulfillment(of: [ready], timeout: 4)
        let port = try XCTUnwrap(listener.port)
        let socketTask = OSAllocatedUnfairLock<URLSessionWebSocketTask?>(initialState: nil)
        let ws = DashScopeRealtimeWS { request in
            XCTAssertTrue(request.value(forHTTPHeaderField: "Authorization") == "Bearer synthetic-grant")
            let ws = URLSession.shared.webSocketTask(with: URL(string: "ws://127.0.0.1:\(port.rawValue)")!)
            socketTask.withLock { $0 = ws }
            return ws
        }
        let finished = expectation(description: "model events")
        let reader = Task {
            defer { finished.fulfill() }
            try await client(ws)
        }
        await fulfillment(of: [received, finished], timeout: 5)
        reader.cancel()
        try await reader.value
        XCTAssertGreaterThanOrEqual(try XCTUnwrap(socketTask.withLock { $0 }).maximumMessageSize, 16 * 1024 * 1024)
    }

    private func checkRealtimeWire(
        _ expected: [String],
        makeModel: @escaping (DashScopeRealtimeWS) -> SkyRealtimeModelPort = { QwenOmniRealtimeAdapter(ws: $0) },
        receive: @escaping (Int, NSDictionary, (String) -> Void) -> Void,
        client: @escaping (SkyRealtimeModelPort, AsyncStream<SkyRealtimeEvent>) async throws -> Void
    ) async throws {
        let input = try launchContract()
        XCTAssertFalse("\(input) \(input.model_grant)".contains("synthetic-grant"))
        try await checkSocket(expected, receive: receive) { ws in
            let model = makeModel(ws)
            let stream = try await model.connect(input)
            XCTAssertTrue(input.model_grant.ephemeral_token.isEmpty)
            try await client(model, stream)
            await model.close()
        }
    }

    func testSidecarKeepsOnlyLatestSpeechAndStopsOnChannelError() async throws {
        let input = try launchContract()
        let expected = ["session.update", "conversation.item.create", "response.create", "input_audio_buffer.append",
                        "conversation.item.create", "response.create", "input_audio_buffer.append", "input_audio_buffer.append"]
        try await checkSocket(expected) { index, event, send in
            switch index {
            case 3: send(#"{"type":"response.done"}"#)
            case 4:
                let content = event.value(forKeyPath: "item.content") as? [NSDictionary]
                XCTAssertEqual(content?.first?["text"] as? String, "latest")
            case 5: send(#"{"type":"response.audio.delta","delta":"AQI="}"#)
            case 6:
                send(#"{"type":"input_audio_buffer.speech_started"}"#)
                send(#"{"type":"response.done"}"#)
                send(#"{"type":"conversation.item.input_audio_transcription.completed","transcript":"stop"}"#)
            case 7: send(#"{"type":"error"}"#)
            default: break
            }
        } client: { ws in
            let voice = QwenVoiceSidecarAdapter(ws: ws)
            var events = await voice.connect(input, token: "synthetic-grant").makeAsyncIterator()
            await voice.speak("first")
            await voice.speak("obsolete")
            await voice.speak("latest")
            await voice.appendAudio(Data([1, 2]))
            guard case .audio = await events.next() else { return XCTFail() }
            await voice.speak("interrupted")
            await voice.appendAudio(Data([3, 4]))
            guard case .speechStarted = await events.next(), case .user("stop") = await events.next() else {
                return XCTFail("Missing speech interruption")
            }
            await voice.appendAudio(Data([5, 6]))
            let end = await events.next()
            XCTAssertNil(end)
        }
    }

    func testDualTrackSpeechInterruptsActionWithUpdatedAuthorization() async throws {
        let tracks = SkyTracks()
        let expected = ["session.update", "conversation.item.create", "response.create",
                        "input_audio_buffer.append", "conversation.item.create", "response.create"]
        try await checkRealtimeWire(expected, makeModel: { ws in
            DualTrackSkyModelAdapter(vision: SkyVisionScheduler(transport: tracks), voice: QwenVoiceSidecarAdapter(ws: ws))
        }) { index, event, send in
            switch index {
            case 0:
                guard let session = event["session"] as? NSDictionary else { return XCTFail() }
                XCTAssertNil(session["video"])
                XCTAssertNil(session["tools"])
                XCTAssertTrue((session["instructions"] as? String)?.contains("zh") == true)
                XCTAssertEqual(session.value(forKeyPath: "turn_detection.create_response") as? Bool, false)
                XCTAssertEqual(session.value(forKeyPath: "turn_detection.interrupt_response") as? Bool, true)
                XCTAssertEqual(session.value(forKeyPath: "input_audio_transcription.model") as? String, "qwen3-asr-flash-realtime")
            case 1, 4:
                let content = event.value(forKeyPath: "item.content") as? [NSDictionary]
                XCTAssertEqual(content?.first?["text"] as? String, index == 1 ? "step" : "done")
            case 2:
                send(#"{"type":"response.audio.delta","delta":"AQI="}"#)
            case 3:
                XCTAssertEqual(event["audio"] as? String, "AwQ=")
                send(#"{"type":"input_audio_buffer.speech_started"}"#)
                send(#"{"type":"response.done"}"#)
                send(#"{"type":"conversation.item.input_audio_transcription.completed","transcript":"reply"}"#)
            case 5:
                send(#"{"type":"response.audio.delta","delta":"AwQ="}"#)
                send(#"{"type":"error"}"#)
            default: break
            }
        } client: { model, stream in
            var events = stream.makeAsyncIterator()
            var turns = tracks.turns.stream.makeAsyncIterator()
            try await model.sendFrame(Data([1]), tail: false)
            guard let (before, first) = await turns.next() else { return XCTFail() }
            XCTAssertTrue(before.instructions.contains("NOT authorized"))
            let inspect = #"{"tool":"inspect","target":{"bundle_id":"app"}}"#
            first.resume(returning: .action(callID: "a", arguments: inspect, text: "step"))
            guard case .transcript("step") = await events.next(), case .action("a", _) = await events.next(),
                  case .audio(let pcm) = await events.next() else { return XCTFail("Missing spoken progress") }
            XCTAssertEqual(pcm, Data([1, 2]))
            await model.beginAction()
            try await model.authorizeSend([.init(channel: "wechat", recipient: "李四")])
            try await model.steer("  ", frame: nil)
            try await model.sendAudio(Data([3, 4]))
            guard case .speechStarted = await events.next(), case .user("reply") = await events.next(),
                  let (redirected, next) = await turns.next() else { return XCTFail("Lost interruption") }
            XCTAssertTrue(redirected.instructions.contains("李四"))
            XCTAssertEqual(redirected.history.last, "User: reply")
            XCTAssertEqual(redirected.jpeg, Data([1]))
            next.resume(returning: .transcript("done"))
            guard case .transcript("done") = await events.next(), case .audio = await events.next() else {
                return XCTFail("Missing final announcement")
            }
            try await model.steer("continue", frame: nil)
            guard let (_, continued) = await turns.next() else { return XCTFail() }
            continued.resume(returning: .action(callID: "b", arguments: inspect, text: nil))
            guard case .action("b", _) = await events.next() else { return XCTFail("Voice error stopped vision") }
        }
    }

    func testRealtimeWebSocketProtocol() async throws {
        let vad: NSDictionary = ["type": "semantic_vad", "create_response": false, "interrupt_response": true]
        let expected = ["session.update", "conversation.item.create", "session.update",
                        "input_audio_buffer.clear", "session.update", "input_audio_buffer.append", "input_image_buffer.append",
                        "input_audio_buffer.append", "input_audio_buffer.append", "input_image_buffer.append",
                        "input_audio_buffer.append", "input_audio_buffer.commit", "conversation.item.create", "response.create", "session.update", "response.create"]
        try await checkRealtimeWire(expected) { index, json, send in
            switch index {
            case 0:
                guard let body = json["session"] as? NSDictionary else { return XCTFail("Missing session") }
                XCTAssertEqual(body["modalities"] as? [String], ["text", "audio"])
                XCTAssertEqual(body["smooth_output"] as? Bool, false)
                XCTAssertEqual(body.value(forKeyPath: "video.input.representation_compact") as? String, "none")
                XCTAssertEqual(body.value(forKeyPath: "audio.input.format.sample_rate") as? Int, 16000)
                XCTAssertEqual(body.value(forKeyPath: "audio.output.format.sample_rate") as? Int, 24000)
                XCTAssertEqual(body.value(forKeyPath: "audio.output.voice") as? String, "voice")
                XCTAssertEqual(body.value(forKeyPath: "input_audio_transcription.model") as? String, "qwen3-asr-flash-realtime")
                XCTAssertEqual(body["turn_detection"] as? NSDictionary, vad)
                XCTAssertTrue((body["instructions"] as? String)?.contains("edit slides") == true)
                XCTAssertTrue((body["instructions"] as? String)?.contains("Never send a WeChat message or file") == true)
                XCTAssertTrue((body["instructions"] as? String)?.contains("0..1000") == true)
                let tool = (body["tools"] as? [NSDictionary])?.first
                XCTAssertTrue((tool?["description"] as? String)?.contains("0..1000") == true)
                XCTAssertTrue((tool?.value(forKeyPath: "parameters.properties.tool.enum") as? [String])?.contains("open_app") == true)
                send(#"{"type":"input_audio_buffer.speech_started"}"#)
                send(#"{"type":"response.created"}"#)
                send(#"{"type":"response.function_call_arguments.done","name":"desktop_action","call_id":"a","arguments":"{\"tool\":\"inspect\",\"target\":{\"bundle_id\":\"app\"}}"}"#)
            case 1: XCTAssertEqual(json.value(forKeyPath: "item.type") as? String, "function_call_output")
            case 2:
                let prompt = json.value(forKeyPath: "session.instructions") as? String ?? ""
                XCTAssertTrue(prompt.contains("李四") && prompt.contains("open chat title once"))
                XCTAssertFalse(prompt.contains("synthetic-grant"))
                send(#"{"type":"response.done"}"#)
            case 4: XCTAssertTrue(json.value(forKeyPath: "session.turn_detection") is NSNull)
            case 5:
                XCTAssertEqual(Data(base64Encoded: json["audio"] as? String ?? ""), Data([7, 8]) + Data(count: 15998))
            case 7, 8, 10: XCTAssertEqual(Data(base64Encoded: json["audio"] as? String ?? ""), Data(count: 16000))
            case 6, 9: XCTAssertEqual(json["image"] as? String, index == 6 ? "AQ==" : "Ag==")
            case 12:
                XCTAssertEqual(json.value(forKeyPath: "item.role") as? String, "user")
                XCTAssertEqual((json.value(forKeyPath: "item.content") as? [NSDictionary])?.first?["type"] as? String, "input_text")
                XCTAssertEqual((json.value(forKeyPath: "item.content") as? [NSDictionary])?.first?["text"] as? String,
                               SkyDesktopAction.postActionCue)
            case 14:
                XCTAssertEqual(json.value(forKeyPath: "session.turn_detection") as? NSDictionary, vad)
                send(#"{"type":"error","error":{"message":"Conversation ALREADY has an active response"}}"#)
                send(#"{"type":"response.done"}"#)
            case 15: send(#"{"type":"error","error":{"message":"other error"}}"#)
            default: break
            }
        } client: { model, stream in
            var it = stream.makeAsyncIterator()
            guard case .speechStarted = await it.next(), case .action("a", let action) = await it.next(),
                  action.tool == .inspect else { return XCTFail("Unexpected events") }
            let record = SkyHarnessActionRecord(tool: "inspect", target: "app", outcome: .ok, detail: nil)
            await model.beginAction()
            try await model.sendAudio(Data([7, 8]))
            try await model.answer("a", record: record, frame: Data([1]))
            try await model.steer("", frame: Data([2]))
            try await model.authorizeSend([.init(channel: "wechat", recipient: "李四")])
            guard case .failed = await it.next() else { return XCTFail("Missing terminal failure") }
        }
    }

    func testRealtimeDropsLiveImagesWhileResponseInFlightAndResumesAfterDone() async throws {
        let pcm = Data([7, 8])
        let vad: NSDictionary = ["type": "semantic_vad", "create_response": false, "interrupt_response": true]
        let expected = [
            "session.update", "input_audio_buffer.append", "input_audio_buffer.append", "input_image_buffer.append",
            "input_audio_buffer.clear", "session.update", "input_audio_buffer.append", "input_image_buffer.append", "input_audio_buffer.append",
            "input_audio_buffer.commit", "conversation.item.create", "response.create", "session.update",
            "input_audio_buffer.append", "input_audio_buffer.append", "session.update",
            "input_audio_buffer.clear", "session.update", "input_audio_buffer.append", "input_image_buffer.append", "input_audio_buffer.append",
            "input_audio_buffer.commit", "conversation.item.create", "response.create", "session.update",
            "input_audio_buffer.append", "input_image_buffer.append",
            "conversation.item.create", "input_audio_buffer.clear", "session.update", "input_audio_buffer.append", "input_image_buffer.append",
            "input_audio_buffer.append", "input_audio_buffer.commit", "conversation.item.create", "response.create", "session.update",
            "input_audio_buffer.append", "session.update"
        ]
        try await checkRealtimeWire(expected) { index, json, send in
            switch index {
            case 1: XCTAssertEqual(Data(base64Encoded: json["audio"] as? String ?? ""), Data(count: 3200))
            case 2, 14, 25, 37: XCTAssertEqual(Data(base64Encoded: json["audio"] as? String ?? ""), Data(count: 640))
            case 3: XCTAssertEqual(json["image"] as? String, "AQ==")
            case 5, 17, 29: XCTAssertTrue(json.value(forKeyPath: "session.turn_detection") is NSNull)
            case 6, 8, 18, 20, 30, 32: XCTAssertEqual(Data(base64Encoded: json["audio"] as? String ?? ""), Data(count: 16000))
            case 7: XCTAssertEqual(json["image"] as? String, Data([10]).base64EncodedString())
            case 10: XCTAssertEqual((json.value(forKeyPath: "item.content") as? [NSDictionary])?.first?["text"] as? String, "go")
            case 12, 36: XCTAssertEqual(json.value(forKeyPath: "session.turn_detection") as? NSDictionary, vad)
            case 13: XCTAssertEqual(json["audio"] as? String, pcm.base64EncodedString())
            case 15: send(#"{"type":"response.done"}"#)
            case 19: XCTAssertEqual(json["image"] as? String, Data([11]).base64EncodedString())
            case 22: XCTAssertEqual((json.value(forKeyPath: "item.content") as? [NSDictionary])?.first?["text"] as? String, "next")
            case 24:
                XCTAssertEqual(json.value(forKeyPath: "session.turn_detection") as? NSDictionary, vad)
                send(#"{"type":"response.done"}"#)
                send(#"{"type":"response.audio_transcript.done","transcript":"idle"}"#)
            case 26: XCTAssertEqual(json["image"] as? String, "BA==")
            case 27: XCTAssertEqual(json.value(forKeyPath: "item.type") as? String, "function_call_output")
            case 31: XCTAssertEqual(json["image"] as? String, "BQ==")
            case 34:
                XCTAssertEqual(json.value(forKeyPath: "item.role") as? String, "user")
                XCTAssertEqual((json.value(forKeyPath: "item.content") as? [NSDictionary])?.first?["type"] as? String, "input_text")
                XCTAssertEqual((json.value(forKeyPath: "item.content") as? [NSDictionary])?.first?["text"] as? String,
                               SkyDesktopAction.postActionCue)
            default: break
            }
        } client: { model, stream in
            try await model.sendFrame(Data([1]), tail: false)
            try await model.steer("go", frame: Data([10]))
            try await model.sendAudio(pcm)
            try await model.sendFrame(Data([2]), tail: true)
            try await model.steer("next", frame: Data([11]))
            // Each session.update marks the end of a batch so a leaked image or early steer cannot go unnoticed.
            try await model.authorizeSend([])
            var it = stream.makeAsyncIterator()
            guard case .transcript("idle") = await it.next() else { return XCTFail("Missing response.done barrier") }
            try await model.sendFrame(Data([4]), tail: true)
            let record = SkyHarnessActionRecord(tool: "inspect", target: "app", outcome: .ok, detail: nil)
            await model.beginAction()
            try await model.answer("a", record: record, frame: Data([5]))
            try await model.sendFrame(Data([6]), tail: true)
            try await model.authorizeSend([])
        }
    }

    func testRealtimeAudioBeforeImageAndEmptyAudioDelta() async throws {
        let expected = ["session.update", "input_audio_buffer.append", "input_audio_buffer.append", "input_image_buffer.append",
                        "input_audio_buffer.append", "input_image_buffer.append", "response.create",
                        "conversation.item.create", "response.create", "conversation.item.create", "response.create",
                        "conversation.item.create", "response.create", "conversation.item.create", "response.create"]
        try await checkRealtimeWire(expected) { index, wire, send in
            switch index {
            case 2, 4:
                XCTAssertTrue((wire["event_id"] as? String)?.hasPrefix("event_") == true)
                XCTAssertEqual(Data(base64Encoded: wire["audio"] as? String ?? ""), Data(count: 640))
            case 3: XCTAssertEqual(wire["image"] as? String, "CQ==")
            case 5: XCTAssertEqual(wire["image"] as? String, "CA==")
            case 6:
                send(#"{"type":"response.audio.delta","delta":""}"#)
                send(#"{"type":"response.created"}"#)
                send(#"{"type":"response.function_call_arguments.done","name":"desktop_action","call_id":"bad1","arguments":"{\"tool\":\"inspect\"}"}"#)
            case 7:
                XCTAssertEqual(wire.value(forKeyPath: "item.type") as? String, "function_call_output")
                XCTAssertEqual(wire.value(forKeyPath: "item.call_id") as? String, "bad1")
                let output = wire.value(forKeyPath: "item.output") as? String ?? ""
                XCTAssertTrue(output.contains("\"outcome\":\"failed\"") && output.contains("SKY_HARNESS_INPUT_INVALID"))
                send(#"{"type":"response.done"}"#)
            case 8:
                send(#"{"type":"response.done"}"#)
                send(#"{"type":"response.audio_transcript.done","transcript":"ready"}"#)
            case 9:
                XCTAssertEqual(wire.value(forKeyPath: "item.type") as? String, "function_call_output")
                XCTAssertEqual(wire.value(forKeyPath: "item.call_id") as? String, "blocked1")
            case 10:
                send(#"{"type":"response.done"}"#)
                send(#"{"type":"response.audio_transcript.done","transcript":"done"}"#)
            case 11:
                XCTAssertEqual(wire.value(forKeyPath: "item.type") as? String, "function_call_output")
                XCTAssertEqual(wire.value(forKeyPath: "item.call_id") as? String, "dropped1")
            case 12:
                send(#"{"type":"response.done"}"#)
                send(#"{"type":"response.audio_transcript.done","transcript":"dropped"}"#)
            case 13:
                XCTAssertEqual(wire.value(forKeyPath: "item.role") as? String, "user")
                XCTAssertEqual((wire.value(forKeyPath: "item.content") as? [NSDictionary])?.first?["type"] as? String, "input_text")
                XCTAssertEqual((wire.value(forKeyPath: "item.content") as? [NSDictionary])?.first?["text"] as? String, "continue")
            case 14:
                send(#"{"type":"response.audio_transcript.done","transcript":"steered"}"#)
            default: break
            }
        } client: { model, stream in
            try await model.sendFrame(Data([9]), tail: false)
            try await model.sendFrame(Data([8]), tail: true)
            try await model.steer("", frame: nil)
            var it = stream.makeAsyncIterator()
            if case .transcript(let text) = await it.next() { XCTAssertEqual(text, "ready") }
            else { XCTFail("Empty audio delta should be skipped") }
            let blocked = SkyHarnessActionRecord(tool: "open_app", target: "self.app", outcome: .blocked, detail: SkyFailure.protected.rawValue)
            try await model.answer("blocked1", record: blocked, frame: nil)
            if case .transcript(let text) = await it.next() { XCTAssertEqual(text, "done") }
            else { XCTFail("Missing completion after empty-frame answer") }
            try await model.sendFrame(Data(), tail: true)
            try await model.answer("dropped1", record: blocked, frame: nil)
            if case .transcript(let text) = await it.next() { XCTAssertEqual(text, "dropped") }
            else { XCTFail("Missing completion after dropped-frame answer") }
            try await model.steer("continue", frame: nil)
            if case .transcript(let text) = await it.next() { XCTAssertEqual(text, "steered") }
            else { XCTFail("Missing completion after text-only steer") }
        }
    }

    func testBackgroundUnixSocket() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.trashItem(at: root, resultingItemURL: nil) }
        let driver = root.appendingPathComponent("Contents/Helpers/CuaDriver.app/Contents/MacOS/cua-driver")
        try FileManager.default.createDirectory(at: driver.deletingLastPathComponent(), withIntermediateDirectories: true)
        let server = """
        #!/usr/bin/python3
        import sys, socket, json
        s = socket.socket(socket.AF_UNIX)
        s.bind(sys.argv[sys.argv.index('--socket')+1])
        s.listen()
        client, _ = s.accept()
        f = client.makefile('r')
        def reply(body):
            client.sendall((json.dumps(body)+'\\n').encode())
        r1 = json.loads(f.readline())
        assert r1 == dict(method='call', name='get_window_state',
                          args=dict(pid=42, window_id=7, include_accessibility_tree=False))
        reply(dict(ok=True, result=dict(structuredContent=dict(screenshot_width=400, screenshot_height=300))))
        r2 = json.loads(f.readline())
        assert r2 == dict(method='call', name='click',
                          args=dict(pid=42, window_id=7, x=8, y=15, delivery_mode='background'))
        reply(dict(ok=True, result={}))
        locked = json.loads(f.readline())
        assert locked == dict(method='call', name='click',
                              args=dict(pid=42, window_id=7, x=200, y=150, delivery_mode='background'))
        reply(dict(ok=True, result=dict(structuredContent=dict(route='accessibility', effect='unverifiable'))))
        escalated = json.loads(f.readline())
        assert escalated == dict(method='call', name='click',
                                 args=dict(pid=42, window_id=7, x=200, y=150, delivery_mode='foreground'))
        reply(dict(ok=True, result={}))
        r3 = json.loads(f.readline())
        assert r3 == dict(method='call', name='click',
                          args=dict(pid=42, window_id=7, x=8, y=15, delivery_mode='background'))
        reply(dict(ok=True, result=dict(isError=True)))
        r4 = json.loads(f.readline())
        assert r4 == dict(method='call', name='press_key',
                          args=dict(pid=42, window_id=7, key='return', delivery_mode='background'))
        reply(dict(ok=True, result={}))
        """
        try Data(server.utf8).write(to: driver)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: driver.path)
        let ready = OSAllocatedUnfairLock<ContinuousClock.Instant?>(initialState: nil)
        let preferred = OSAllocatedUnfairLock<Int?>(initialState: nil)
        let adapter = EmbeddedCUAActionAdapter(host: EmbeddedCUA(directory: root, bundle: root), window: { _, id in
            preferred.withLock { $0 = id }
            if let id, id != 7 { return nil }
            guard let time = ready.withLock({ $0 }), time <= .now else { return nil }
            return (42, 7, CGRect(x: 100, y: 50, width: 500, height: 400), CGRect(x: 0, y: 0, width: 1000, height: 1000), 2)
        }, launcher: { bundle in
            XCTAssertEqual(bundle, "app")
            ready.withLock { XCTAssertNil($0); $0 = .now + .milliseconds(25) }
        })
        let open = SkyDesktopAction(tool: .open_app, target: .init(bundle_id: "app"))
        try await adapter.execute(open)
        XCTAssertLessThanOrEqual(try XCTUnwrap(ready.withLock { $0 }), .now)
        try await adapter.execute(open)
        let click = SkyDesktopAction(tool: .click, target: .init(bundle_id: "app", x: 110, y: 70))
        try await adapter.execute(click, capturedTarget: nil)
        let target = SkyCapturedTarget(bundleID: "app", windowID: 7)
        let center = SkyDesktopAction(tool: .click, target: .init(bundle_id: "app", x: 500, y: 500))
        try await adapter.execute(center, capturedTarget: target)
        XCTAssertEqual(preferred.withLock { $0 }, 7)
        let outside = SkyDesktopAction(tool: .click, target: .init(bundle_id: "app", x: 1001, y: 500))
        for captured in [target, nil] as [SkyCapturedTarget?] {
            do { try await adapter.execute(outside, capturedTarget: captured); XCTFail("Out of bounds") }
            catch { XCTAssertEqual(error as? SkyFailure, .action) }
        }
        do { try await adapter.execute(click, capturedTarget: .init(bundleID: "app", windowID: 999)); XCTFail("Missing window") }
        catch { XCTAssertEqual(error as? SkyFailure, .action) }
        do { try await adapter.execute(click); XCTFail("Expected SkyFailure.action on isError") }
        catch { XCTAssertEqual(error as? SkyFailure, .action) }
        try await adapter.execute(.init(tool: .key, target: .init(bundle_id: "app"), key: "return"))
        await adapter.stop()
    }

    func testMediaRedirectStopsSessionAndStillPublishesFailure() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [SkyUpload.self]
        let sync = SkyL5SyncClient(configuration: config) { ("https://redirect.invalid", "test-pairing") }
        let fixture = SkyFixture()
        let audio = SilentSkyAudioIOAdapter(capture: { Data(count: 640) }, render: { _ in })
        let agent = SkyHarnessAgent(.init(model: fixture, screen: fixture, audio: audio, actions: fixture, sync: sync, floor: nil, ownID: "self.app"))
        _ = try await agent.call("sky_harness_start", launch.objectValue!)
        let deadline = ContinuousClock.now + .seconds(3)
        while ContinuousClock.now < deadline {
            let status = try await JSONDecoder().decode(SkyHarnessStatusPayload.self, from: agent.snapshot())
            if status.recent_events.last?.final_status == .failed {
                XCTAssertFalse(status.active)
                XCTAssertEqual(status.recent_events.first?.kind, .session_started)
                XCTAssertEqual(status.recent_events.last?.kind, .session_ended)
                XCTAssertEqual(status.recent_events.map(\.seq), Array(status.recent_events.indices))
                XCTAssertTrue(status.l5_video_refs.isEmpty)
                return
            }
            try await Task.sleep(for: .milliseconds(20))
        }
        await agent.halt()
        XCTFail("Missing terminal failure after rejected upload")
    }

    func testSkyEventsNotHeadOfLineBlockedBySlowMediaUpload() async throws {
        let mediaInFlight = expectation(description: "first media chunk in flight")
        let startedBeforeMedia = expectation(description: "session_started arrived before media finished")
        let userEventBeforeMedia = expectation(description: "user_text arrived while media still blocked")
        let mediaCompleted = expectation(description: "blocked media chunk released and completed")
        let releaseMedia = DispatchSemaphore(value: 0)
        struct State {
            var blockedFirstMedia = false
            var mediaFinished = false
            var eventsBeforeMedia: [SkyHarnessEvent.Kind] = []
        }
        let state = OSAllocatedUnfairLock(initialState: State())
        SkyUpload.slowMedia = { mime, event, finish in
            if mime != nil {
                let shouldBlock = state.withLock { s -> Bool in
                    guard !s.blockedFirstMedia else { return false }
                    s.blockedFirstMedia = true
                    return true
                }
                if shouldBlock {
                    mediaInFlight.fulfill()
                    DispatchQueue.global().async {
                        _ = releaseMedia.wait(timeout: .now() + 4)
                        state.withLock { $0.mediaFinished = true }
                        finish()
                        mediaCompleted.fulfill()
                    }
                    return
                }
                finish()
                return
            }
            if let kind = event?.kind {
                let finished = state.withLock { s -> Bool in
                    if !s.mediaFinished { s.eventsBeforeMedia.append(kind) }
                    return s.mediaFinished
                }
                if kind == .session_started {
                    XCTAssertFalse(finished)
                    startedBeforeMedia.fulfill()
                } else if kind == .user_text {
                    XCTAssertFalse(finished)
                    userEventBeforeMedia.fulfill()
                    releaseMedia.signal()
                }
            }
            finish()
        }
        defer {
            releaseMedia.signal()
            SkyUpload.slowMedia = nil
        }
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [SkyUpload.self]
        let sync = SkyL5SyncClient(configuration: config) { ("https://slow-media.invalid", "test-pairing") }
        let fixture = SkyFixture()
        let audio = SilentSkyAudioIOAdapter(capture: { Data(count: 640) }, render: { _ in })
        let agent = SkyHarnessAgent(.init(model: fixture, screen: fixture, audio: audio, actions: fixture,
                                          sync: sync, floor: nil, ownID: "self.app"))
        _ = try await agent.call("sky_harness_start", launch.objectValue!)
        await fulfillment(of: [mediaInFlight, startedBeforeMedia], timeout: 4)
        try await agent.injectText("ping")
        await fulfillment(of: [userEventBeforeMedia, mediaCompleted], timeout: 4)
        _ = try await agent.call("sky_harness_stop", ["harness_session_id": "test"])
        let observed = state.withLock { $0.eventsBeforeMedia }
        XCTAssertTrue(observed.contains(.session_started))
        XCTAssertTrue(observed.contains(.user_text))
        let final = try await JSONDecoder().decode(SkyHarnessStatusPayload.self, from: agent.snapshot())
        XCTAssertEqual(final.recent_events.last?.kind, .session_ended)
        XCTAssertFalse(final.l5_video_refs.isEmpty)
    }

    func testOpenAppFocusesTargetAndCloseBoundsSlowMediaDrain() async throws {
        let blocked = expectation(description: "video upload in flight")
        SkyUpload.slowMedia = { mime, _, finish in
            if mime == "video/h264" { blocked.fulfill(); return }
            finish()
        }
        defer { SkyUpload.slowMedia = nil }
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [SkyUpload.self]
        let sync = SkyL5SyncClient(configuration: config) { ("https://slow-media.invalid", "test-pairing") }
        let fixture = SkyFixture()
        let audio = SilentSkyAudioIOAdapter(capture: { Data(count: 640) }, render: { _ in })
        let agent = SkyHarnessAgent(.init(model: fixture, screen: fixture, audio: audio, actions: fixture,
                                          sync: sync, floor: nil, ownID: "self.app", mediaDrainTimeout: .milliseconds(150)))
        _ = try await agent.call("sky_harness_start", launch.objectValue!)
        await fulfillment(of: [blocked, fixture.focused, fixture.finished], timeout: 3)
        let start = ContinuousClock.now
        let stop = try await agent.call("sky_harness_stop", ["harness_session_id": "test"])
        let elapsed = start.duration(to: .now)
        XCTAssertGreaterThanOrEqual(elapsed, .milliseconds(150))
        XCTAssertLessThan(elapsed, .seconds(1))
        XCTAssertEqual(stop.objectValue?["structuredContent"]?.objectValue?["status"], "stopped")
        let final = try await JSONDecoder().decode(SkyHarnessStatusPayload.self, from: agent.snapshot())
        XCTAssertEqual(final.recent_events.last?.kind, .session_ended)
        XCTAssertEqual(final.recent_events.last?.final_status, .completed)
        XCTAssertNotNil(final.recent_events.last?.l5_audio_ref)
        XCTAssertTrue(final.l5_video_refs.isEmpty)
    }

    func testToolHostActionGateMediaAndShutdown() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.trashItem(at: root, resultingItemURL: nil) }
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [SkyUpload.self]
        let sync = SkyL5SyncClient(configuration: config) { ("https://fixture.invalid", "test-pairing") }
        let fixture = SkyFixture()
        let audio = SilentSkyAudioIOAdapter(capture: { Data(count: 640) }, render: { _ in })
        let agent = SkyHarnessAgent(.init(model: fixture, screen: fixture, audio: audio, actions: fixture,
                                          sync: sync, floor: nil, ownID: "self.app"))
        let desktop = try Desktop(store: root.appendingPathComponent("state"), resources: root, skyHarness: agent)
        let wire = RegressionWire()
        await desktop.start(transport: wire)
        func rpc(_ name: String, _ args: Value) async throws -> [String: Value] {
            let id = Value.string(UUID().uuidString)
            try wire.feed(["id": id, "method": "tools/call", "params": ["name": .string("sky_harness_" + name), "arguments": args]])
            let reply = try await wire.next(id: id)
            return try XCTUnwrap(reply.objectValue?["result"]?.objectValue?["structuredContent"]?.objectValue)
        }
        try wire.feed(["id": "list", "method": "tools/list"])
        let list = try await wire.next(id: "list")
        XCTAssertTrue(list.objectValue?["result"]?.objectValue?["tools"]?.arrayValue?.contains {
            $0.objectValue?["name"] == "sky_harness_start"
        } == true)
        let started = try await rpc("start", launch)
        XCTAssertEqual(started["status"], "started")
        await fulfillment(of: [fixture.finished], timeout: 5)
        let recipient: Value = ["channel": "wechat", "recipient": "李四"]
        let steer = try await rpc("steer", ["harness_session_id": "test", "instruction": "reply",
                                            "authorized_send_recipient": recipient])
        XCTAssertEqual(steer["status"], "steered")
        let status = try await rpc("status", [:])
        XCTAssertEqual(status["active"], true)
        XCTAssertEqual(status["authorized_send_recipients"], .array([recipient]))
        let stop = try await rpc("stop", ["harness_session_id": "test"])
        XCTAssertEqual(stop["status"], "stopped")
        let final = try await JSONDecoder().decode(SkyHarnessStatusPayload.self, from: agent.snapshot())
        let events = final.recent_events
        XCTAssertEqual(events.map(\.seq), Array(events.indices))
        XCTAssertEqual(events.first?.kind, .session_started)
        XCTAssertEqual(events.last?.kind, .session_ended)
        XCTAssertNotNil(events.last?.l5_audio_ref)
        XCTAssertNotNil(events.last?.l5_video_ref)
        XCTAssertEqual(final.l5_video_refs.count, 2)
        let actions = events.compactMap(\.action)
        XCTAssertEqual(actions.map(\.outcome), [.blocked, .blocked, .blocked, .ok])
        XCTAssertEqual(actions.compactMap(\.detail), Array(repeating: SkyFailure.protected.rawValue, count: 3))
        XCTAssertEqual(actions.last?.target, "com.tencent.xinWeChat")
        for file in try FileManager.default.contentsOfDirectory(at: root.appendingPathComponent("state"), includingPropertiesForKeys: nil)
            where file.lastPathComponent.hasPrefix("audit.sqlite") {
            XCTAssertFalse(try Data(contentsOf: file).contains(Data("synthetic-grant".utf8)))
        }
        for reason in ["escape", "pause", "reset", "stop"] {
            _ = try await rpc("start", launch)
            switch reason {
            case "escape": await agent.escape(at: 1); await agent.escape(at: 1.25)
            case "pause": await desktop.pause(.manual); await desktop.resume(.manual)
            case "reset":
                try wire.feed(["id": "reset", "method": "initialize", "params": ["protocolVersion": "2025-06-18", "capabilities": [:], "clientInfo": [:]]])
                _ = try await wire.next(id: "reset")
            default: await desktop.stop()
            }
            let ended = try await JSONDecoder().decode(SkyHarnessStatusPayload.self, from: agent.snapshot())
            XCTAssertEqual(ended.recent_events.last?.final_status, reason == "pause" ? .paused : .cancelled)
        }
    }

    func testActionWaitsForPostExecuteFrame() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [SkyUpload.self]
        let sync = SkyL5SyncClient(configuration: config) { ("https://post-frame.invalid", "test-pairing") }
        let fixture = SkyFixture(postExecuteClick: true)
        let audio = SilentSkyAudioIOAdapter(capture: { Data(count: 640) }, render: { _ in })
        let agent = SkyHarnessAgent(.init(model: fixture, screen: fixture, audio: audio, actions: fixture,
                                          sync: sync, floor: nil, ownID: "self.app"))
        _ = try await agent.call("sky_harness_start", launch.objectValue!)
        await fulfillment(of: [fixture.finished], timeout: 3)
        _ = try await agent.call("sky_harness_stop", ["harness_session_id": "test"])
    }
    func testNativeAudioConverterSetsChannelMapForMultiChannelVPIO() throws {
        let layout = try XCTUnwrap(AVAudioChannelLayout(layoutTag: kAudioChannelLayoutTag_DiscreteInOrder | 9))
        let vpio = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 48000, interleaved: false, channelLayout: layout)
        let output = try XCTUnwrap(AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: false))
        let multi = try XCTUnwrap(NativeAVAudioIOAdapter.makeConverter(from: vpio, to: output))
        XCTAssertEqual(multi.channelMap, [0])
        let input = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: vpio, frameCapacity: 480))
        input.frameLength = 480
        input.floatChannelData?[0][0] = 0.5
        let pcm = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: output, frameCapacity: 160))
        var supplied = false
        var error: NSError?
        let status = multi.convert(to: pcm, error: &error) { _, state in
            if supplied { state.pointee = .noDataNow; return nil }
            supplied = true; state.pointee = .haveData; return input
        }
        XCTAssertNil(error)
        XCTAssertNotEqual(status, .error)
        XCTAssertGreaterThan(pcm.frameLength, 0)
        let mono = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 48000, channels: 1))
        let single = try XCTUnwrap(NativeAVAudioIOAdapter.makeConverter(from: mono, to: output))
        XCTAssertEqual(single.inputFormat.channelCount, 1)
    }

    func testInspectRefocusesWhenTargetUnmatched() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [SkyUpload.self]
        let sync = SkyL5SyncClient(configuration: config) { ("https://inspect-refocus.invalid", "test-pairing") }
        let fixture = SkyFixture(inspectRefocus: true)
        let audio = SilentSkyAudioIOAdapter(capture: { Data(count: 640) }, render: { _ in })
        let agent = SkyHarnessAgent(.init(model: fixture, screen: fixture, audio: audio, actions: fixture,
                                          sync: sync, floor: nil, ownID: "self.app"))
        _ = try await agent.call("sky_harness_start", launch.objectValue!)
        await fulfillment(of: [fixture.focused, fixture.finished], timeout: 3)
        let calls = await fixture.focusCalls
        XCTAssertEqual(calls, ["com.tencent.xinWeChat"])
        _ = try await agent.call("sky_harness_stop", ["harness_session_id": "test"])
    }

    func testResolveBundleIDPreservesDotIdentifiersAndResolvesFinder() {
        XCTAssertEqual(SkyActionTarget.resolveBundleID("self.app"), "self.app")
        XCTAssertEqual(SkyActionTarget.resolveBundleID("slides.app"), "slides.app")
        XCTAssertEqual(SkyActionTarget.resolveBundleID("Finder"), "com.apple.finder")
    }
}

private struct SkyTracks: SkyVisionTransportPort {
    let turns = AsyncStream<(SkyVisionTurnRequest, CheckedContinuation<SkyVisionTurnResult, Error>)>.makeStream()

    func configure(_ launch: SkyHarnessLaunchContract, token: String) {}
    func infer(_ request: SkyVisionTurnRequest) async throws -> SkyVisionTurnResult {
        try await withCheckedThrowingContinuation { turns.continuation.yield((request, $0)) }
    }
    func close() {}
}

private actor SkyFixture: SkyRealtimeModelPort, SkyScreenCapturePort, SkyActionExecutorPort {
    nonisolated let finished = XCTestExpectation(description: "action feedback")
    nonisolated let focused = XCTestExpectation(description: "open_app captures WeChat")
    private let connecting = XCTestExpectation(description: "model connects before capture startup finishes")
    private let postExecuteClick: Bool
    private let inspectRefocus: Bool
    private(set) var focusCalls: [String] = []
    private var inspectAnswers = 0
    private var input: AsyncStream<SkyRealtimeEvent>.Continuation?
    private var frames: AsyncThrowingStream<SkyScreenFrame, Error>.Continuation?
    private var first = true
    private var sawSteer = false

    init(postExecuteClick: Bool = false, inspectRefocus: Bool = false) {
        self.postExecuteClick = postExecuteClick
        self.inspectRefocus = inspectRefocus
    }

    func connect(_ launch: SkyHarnessLaunchContract) -> AsyncStream<SkyRealtimeEvent> {
        sawSteer = false
        if first { connecting.fulfill() }
        return AsyncStream { input = $0 }
    }
    func start(targetApp: String?) async -> AsyncThrowingStream<SkyScreenFrame, Error> {
        if first {
            let result = await XCTWaiter.fulfillment(of: [connecting], timeout: 2)
            XCTAssertEqual(result, .completed)
        }
        return AsyncThrowingStream {
            frames = $0
            let target = targetApp.map { SkyCapturedTarget(bundleID: $0, windowID: 3) }
            $0.yield(.init(jpeg: Data([1]), h264: Data([0, 0, 0, 1, 5]), target: target))
        }
    }
    private var authorized: [SkyAuthorizedSendRecipient] = []
    func authorizeSend(_ recipients: [SkyAuthorizedSendRecipient]) { authorized = recipients }
    func steer(_ text: String, frame: Data?) {
        if !sawSteer {
            sawSteer = true
            XCTAssertEqual(frame, Data([1]))
        }
        if text == "reply" {
            XCTAssertEqual(authorized, [.init(channel: "wechat", recipient: "李四")])
            XCTAssertEqual(frame, Data([2]))
        }
        guard first else { return }
        first = false
        if postExecuteClick {
            input?.yield(.action("click1", .init(tool: .click, target: .init(bundle_id: "slides.app", x: 500, y: 500))))
            return
        }
        if inspectRefocus {
            input?.yield(.action("inspect1", .init(tool: .inspect, target: .init(bundle_id: "com.tencent.xinWeChat"))))
            input?.yield(.action("inspect2", .init(tool: .inspect, target: .init(bundle_id: "com.tencent.xinWeChat"))))
            return
        }
        for bundle in ["self.app", "com.apple.SecurityAgent", "com.apple.LocalAuthentication.UIAgent", "com.tencent.xinWeChat"] {
            input?.yield(.action(bundle, .init(tool: .open_app, target: .init(bundle_id: bundle))))
        }
    }
    func execute(_ action: SkyDesktopAction, capturedTarget: SkyCapturedTarget?) async {
        if postExecuteClick {
            let sink = frames
            sink?.yield(.init(jpeg: Data([2]), h264: Data([0, 0, 0, 1, 2]), target: capturedTarget))
            Task {
                try? await Task.sleep(for: .milliseconds(250))
                sink?.yield(.init(jpeg: Data([3]), h264: Data([0, 0, 0, 1, 3]), target: capturedTarget))
            }
            return
        }
        if inspectRefocus {
            XCTAssertEqual(action.tool, .inspect)
            XCTAssertEqual(action.target.bundle_id, "com.tencent.xinWeChat")
            return
        }
        XCTAssertEqual(action.target.bundle_id, "com.tencent.xinWeChat")
        XCTAssertEqual(capturedTarget, SkyCapturedTarget(bundleID: "slides.app", windowID: 3))
        frames?.yield(.init(jpeg: Data([3]), h264: Data([0, 0, 0, 1, 1])))
    }
    func focusTarget(_ bundleID: String) {
        focusCalls.append(bundleID)
        XCTAssertEqual(bundleID, "com.tencent.xinWeChat")
        if inspectRefocus {
            let sink = frames
            Task {
                try? await Task.sleep(for: .milliseconds(40))
                sink?.yield(.init(jpeg: Data([2]), h264: Data([0, 0, 0, 1, 2]),
                                  target: SkyCapturedTarget(bundleID: bundleID, windowID: 7)))
            }
            focused.fulfill()
            return
        }
        frames?.yield(.init(jpeg: Data([2]), h264: Data([0, 0, 0, 1, 2]),
                            target: SkyCapturedTarget(bundleID: bundleID, windowID: 7)))
        focused.fulfill()
    }
    func sendAudio(_ pcm16: Data) {}
    func sendFrame(_ jpeg: Data, tail: Bool) {
        XCTAssertTrue(sawSteer)
    }
    func beginAction() {}
    func answer(_ id: String, record: SkyHarnessActionRecord, frame: Data?) {
        if record.outcome == .blocked {
            XCTAssertNil(frame)
            return
        }
        XCTAssertEqual(frame, postExecuteClick ? Data([3]) : Data([2]))
        if inspectRefocus {
            inspectAnswers += 1
            if inspectAnswers == 2 { finished.fulfill() }
            return
        }
        finished.fulfill()
    }
    func close() { input?.finish() }
    func stop() { frames?.finish() }
}

private final class SkyUpload: URLProtocol {
    static var slowMedia: ((String?, SkyHarnessEvent?, @escaping () -> Void) -> Void)?
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        do {
            XCTAssertTrue(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-pairing")
            let url = try XCTUnwrap(request.url)
            if url.host == "redirect.invalid", url.path == "/v1/media/chunks" {
                let redirect = URLRequest(url: URL(string: "https://forbidden.invalid/chunk")!)
                let response = HTTPURLResponse(url: url, statusCode: 307, httpVersion: nil,
                                               headerFields: ["Location": redirect.url!.absoluteString])!
                client?.urlProtocol(self, wasRedirectedTo: redirect, redirectResponse: response)
                client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
                client?.urlProtocolDidFinishLoading(self)
                return
            }
            XCTAssertNotEqual(url.host, "forbidden.invalid")
            let stream = try XCTUnwrap(request.httpBodyStream)
            stream.open()
            defer { stream.close() }
            var data = Data(), bytes = [UInt8](repeating: 0, count: 4096)
            while stream.hasBytesAvailable {
                let count = stream.read(&bytes, maxLength: bytes.count)
                guard count > 0 else { break }
                data.append(contentsOf: bytes.prefix(count))
            }
            let ref = "l5:" + String(repeating: "a", count: 64)
            var reply: [String: Any] = ["raw_ref": ref]
            var decodedEvent: SkyHarnessEvent?
            var mediaMime: String?
            if url.path == "/v1/media/chunks" {
                let body = try JSONDecoder().decode(SkyHarnessMediaChunkPayload.self, from: data)
                mediaMime = body.mime
                XCTAssertEqual(body.mime, body.track.format == "h264" ? "video/h264" : "audio/pcm")
                if url.host == "fixture.invalid", body.mime == "video/h264", body.track.seq == 1 {
                    XCTAssertEqual(body.payload_base64, Data([0, 0, 0, 1, 1, 0, 0, 0, 1, 2]))
                }
                reply = ["event": reply]
            } else {
                XCTAssertEqual(url.path, "/v1/sky-harness/events")
                decodedEvent = try JSONDecoder().decode(SkyHarnessEvent.self, from: data)
            }
            let replyData = try JSONSerialization.data(withJSONObject: reply)
            let respond = {
                self.client?.urlProtocol(self, didReceive: HTTPURLResponse(url: url, statusCode: 202, httpVersion: nil, headerFields: nil)!, cacheStoragePolicy: .notAllowed)
                self.client?.urlProtocol(self, didLoad: replyData)
                self.client?.urlProtocolDidFinishLoading(self)
            }
            if url.host == "slow-media.invalid", let hook = Self.slowMedia {
                hook(mediaMime, decodedEvent, respond)
            } else {
                respond()
            }
        } catch { client?.urlProtocol(self, didFailWithError: error) }
    }
}
