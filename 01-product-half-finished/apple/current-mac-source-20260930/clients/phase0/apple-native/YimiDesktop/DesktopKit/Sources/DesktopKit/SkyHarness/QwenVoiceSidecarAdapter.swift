import Foundation
import os

actor QwenVoiceSidecarAdapter: SkyVoiceChannelPort {
    private static let log = Logger(subsystem: "ai.yimi.desktop", category: "SkyHarness")
    private let ws: DashScopeRealtimeWS
    private var reader: Task<Void, Never>?
    private var responseInFlight = false
    private var pendingSpeak: String?

    init(ws: DashScopeRealtimeWS = DashScopeRealtimeWS()) {
        self.ws = ws
    }

    func connect(_ launch: SkyHarnessLaunchContract, token: String) async -> AsyncStream<SkyVoiceEvent> {
        let (stream, sink) = AsyncStream<SkyVoiceEvent>.makeStream()
        do {
            let grant = launch.model_grant
            let events = try await ws.connect(grant.realtime_url, token: token)
            let session = DashScopeRealtimeWS.audioSession(voice: grant.voice, instructions: launch.voiceSidecarInstructions)
            try await ws.write([["type": "session.update", "session": session]])
            reader = Task {
                defer { sink.finish() }
                do {
                    for try await event in events {
                        switch event.type {
                        case "response.audio.delta":
                            let pcm = try event.audio
                            if !pcm.isEmpty { sink.yield(.audio(pcm)) }
                        case "input_audio_buffer.speech_started":
                            pendingSpeak = nil
                            sink.yield(.speechStarted)
                        case "conversation.item.input_audio_transcription.completed":
                            if let text = event.transcript { sink.yield(.user(text)) }
                        case "response.created": responseInFlight = true
                        case "response.done":
                            responseInFlight = false
                            if let text = pendingSpeak {
                                pendingSpeak = nil
                                await speak(text)
                            }
                        case "error":
                            let message = event.error?.message?.lowercased() ?? ""
                            guard message.contains("already has an active response") ||
                                  message.contains("another response is in progress") else { throw SkyFailure.realtime }
                            responseInFlight = true
                        default: break
                        }
                    }
                } catch {
                    if !Task.isCancelled { await disconnect(error) }
                }
            }
        } catch {
            await disconnect(error)
            sink.finish()
        }
        return stream
    }

    func appendAudio(_ pcm16: Data) async {
        guard reader != nil else { return }
        await send([["type": "input_audio_buffer.append", "audio": pcm16.base64EncodedString()]])
    }

    func speak(_ text: String) async {
        guard reader != nil else { return }
        if responseInFlight {
            pendingSpeak = text
            return
        }
        responseInFlight = true
        await send([DashScopeRealtimeWS.message(text), ["type": "response.create"]])
    }

    private func send(_ events: [[String: Any]]) async {
        do {
            try await ws.write(events)
        } catch {
            await disconnect(error)
        }
    }

    private func disconnect(_ error: Error) async {
        Self.log.error("Voice channel disabled: \(String(describing: type(of: error)), privacy: .public)")
        await close()
    }

    func close() async {
        reader?.cancel()
        reader = nil
        pendingSpeak = nil
        responseInFlight = false
        await ws.close()
    }
}
