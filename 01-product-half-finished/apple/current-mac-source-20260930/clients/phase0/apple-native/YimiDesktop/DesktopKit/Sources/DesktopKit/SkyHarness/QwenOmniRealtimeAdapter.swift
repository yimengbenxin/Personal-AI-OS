import Foundation
import os

actor QwenOmniRealtimeAdapter: SkyRealtimeModelPort {
    private struct PendingTurn {
        var frames: [[String: Any]] = [], items: [[String: Any]] = [], create = false
        var isEmpty: Bool { frames.isEmpty && items.isEmpty && !create }
    }
    private static let log = Logger(subsystem: "ai.yimi.desktop", category: "SkyHarness")
    private let ws: DashScopeRealtimeWS
    private var launch: SkyHarnessLaunchContract?
    private var reader: Task<Void, Never>?
    private var responseInFlight = false, pending = PendingTurn()
    private var pacer = SkyFramePacer()
    private var now: TimeInterval { ProcessInfo.processInfo.systemUptime }

    init(ws: DashScopeRealtimeWS = DashScopeRealtimeWS()) {
        self.ws = ws
    }

    func connect(_ launch: SkyHarnessLaunchContract) async throws -> AsyncStream<SkyRealtimeEvent> {
        await close()
        let grant = launch.model_grant
        let token = grant.ephemeral_token
        grant.ephemeral_token.removeAll()
        let events = try await ws.connect(grant.realtime_url, token: token)
        self.launch = launch
        let instructions = try launch.modelInstructions(authorized: launch.authorized_send_recipients ?? [])
        var session = DashScopeRealtimeWS.audioSession(voice: grant.voice, instructions: instructions)
        session["tools"] = [SkyDesktopAction.toolSchema]
        session["video"] = ["input": ["representation_compact": "none"]]
        try await ws.write([["type": "session.update", "session": session]])
        let (stream, sink) = AsyncStream<SkyRealtimeEvent>.makeStream()
        reader = Task {
            defer { sink.finish() }
            do {
                for try await event in events {
                    switch event.type {
                    case "response.audio.delta":
                        let pcm = try event.audio
                        if !pcm.isEmpty { sink.yield(.audio(pcm)) }
                    case "response.audio_transcript.done": if let text = event.transcript { sink.yield(.transcript(text)) }
                    case "conversation.item.input_audio_transcription.completed":
                        if let text = event.transcript { sink.yield(.user(text)) }
                    case "input_audio_buffer.speech_started": sink.yield(.speechStarted)
                    case "input_audio_buffer.speech_stopped": sink.yield(.speechStopped)
                    case "response.function_call_arguments.done":
                        guard let id = event.call_id, let args = event.arguments else { throw SkyFailure.realtime }
                        let isAction = event.name == "desktop_action"
                        if isAction, let action = try? JSONDecoder().decode(SkyDesktopAction.self, from: Data(args.utf8)) {
                            sink.yield(.action(id, action))
                        } else {
                            try await answer(id, record: SkyHarnessActionRecord(tool: event.name ?? "desktop_action",
                                target: "", outcome: .failed, detail: SkyFailure.invalid.rawValue), frame: nil)
                        }
                    case "response.created": responseInFlight = true
                    case "response.done":
                        if !pending.isEmpty {
                            let next = pending
                            pending = PendingTurn()
                            try await startResponse(commitFrames: next.frames, trailingItems: next.items)
                        } else { responseInFlight = false }
                    case "error":
                        let message = event.error?.message?.lowercased() ?? ""
                        guard message.contains("already has an active response") ||
                              message.contains("another response is in progress") else { throw SkyFailure.realtime }
                        responseInFlight = true
                        pending.create = true
                    default: break
                    }
                }
            } catch {
                guard !Task.isCancelled else { return }
                let kind = (error as? SkyFailure)?.rawValue ?? String(describing: type(of: error))
                Self.log.error("realtime reader failed: \(kind, privacy: .public)")
                sink.yield(.failed)
            }
        }
        return stream
    }

    func sendAudio(_ pcm16: Data) async throws {
        try await ws.write(encodedCommands(pacer.audio(pcm16, at: now)))
    }

    func sendFrame(_ jpeg: Data, tail: Bool) async throws {
        let time = now
        var commands = pacer.heartbeat(at: time)
        commands += pacer.live([jpeg], at: time, tail: tail)
        let busy = responseInFlight
        try await ws.write(encodedCommands(commands), allowImage: { !busy && !responseInFlight })
    }

    func beginAction() {
        pacer.beginBlock()
    }

    private func encodedCommands(_ commands: [SkyFramePacer.Command]) -> [[String: Any]] {
        commands.compactMap {
            switch $0 {
            case .appendAudio(let data): return ["type": "input_audio_buffer.append", "audio": data.base64EncodedString()]
            case .appendImage(let data): return ["type": "input_image_buffer.append", "image": data.base64EncodedString()]
            case .drop: return nil
            }
        }
    }

    func authorizeSend(_ recipients: [SkyAuthorizedSendRecipient]) async throws {
        guard let launch else { throw SkyFailure.realtime }
        let updated = try launch.modelInstructions(authorized: recipients)
        try await ws.write([["type": "session.update", "session": ["instructions": updated]]])
    }

    func steer(_ text: String, frame: Data?) async throws {
        let frames = try frame.map { try pacer.steerBlock($0, at: now) } ?? []
        try await submitTurn(frames: frames, text: text)
    }

    func answer(_ id: String, record: SkyHarnessActionRecord, frame: Data?) async throws {
        let frames = try frame.map { try pacer.actionBlock($0, at: now) } ?? []
        let output = String(decoding: try JSONEncoder().encode(record), as: UTF8.self)
        let item: [String: Any] = ["type": "function_call_output", "call_id": id, "output": output]
        try await submitTurn(leading: [["type": "conversation.item.create", "item": item]],
                             frames: frames, text: frame == nil ? "" : SkyDesktopAction.postActionCue)
    }

    private func submitTurn(leading: [[String: Any]] = [], frames: [SkyFramePacer.Command], text: String) async throws {
        let encoded = encodedCommands(frames)
        let items = text.isEmpty ? [] : [DashScopeRealtimeWS.message(text)]
        guard responseInFlight else { return try await startResponse(leadingItems: leading, commitFrames: encoded, trailingItems: items) }
        pending.frames += encoded
        pending.items += items
        pending.create = true
        if !leading.isEmpty { try await ws.write(leading) }
    }

    private func startResponse(leadingItems: [[String: Any]] = [], commitFrames: [[String: Any]] = [],
                               trailingItems: [[String: Any]] = []) async throws {
        responseInFlight = true
        let tail = trailingItems + [["type": "response.create"]]
        let batch = commitFrames.isEmpty ? leadingItems + tail
            : leadingItems + [["type": "input_audio_buffer.clear"], ["type": "session.update", "session": ["turn_detection": NSNull()]]]
              + commitFrames + [["type": "input_audio_buffer.commit"]] + tail
              + [["type": "session.update", "session": ["turn_detection": DashScopeRealtimeWS.vad]]]
        do {
            try await ws.write(batch)
        } catch {
            responseInFlight = false
            throw error
        }
    }

    func close() async {
        reader?.cancel()
        reader = nil
        launch = nil
        responseInFlight = false
        pending = PendingTurn()
        pacer = SkyFramePacer()
        await ws.close()
    }
}
