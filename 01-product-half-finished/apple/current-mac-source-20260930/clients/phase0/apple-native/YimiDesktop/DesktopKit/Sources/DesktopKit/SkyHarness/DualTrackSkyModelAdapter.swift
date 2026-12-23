import Foundation

actor DualTrackSkyModelAdapter: SkyRealtimeModelPort {
    private let vision: SkyVisionScheduler
    private let voice: SkyVoiceChannelPort
    private var bridges: [Task<Void, Never>] = []
    private var sink: AsyncStream<SkyRealtimeEvent>.Continuation?

    init(vision: SkyVisionScheduler = SkyVisionScheduler(transport: QwenFlashVisionAdapter()),
         voice: SkyVoiceChannelPort = QwenVoiceSidecarAdapter()) {
        self.vision = vision
        self.voice = voice
    }

    func connect(_ launch: SkyHarnessLaunchContract) async throws -> AsyncStream<SkyRealtimeEvent> {
        let grant = launch.model_grant
        _ = try DashScopeRealtimeWS.validatedURL(grant.realtime_url)
        let token = grant.ephemeral_token
        grant.ephemeral_token.removeAll()
        let decisions = try await vision.connect(launch, token: token)
        let speech = await voice.connect(launch, token: token)
        let (stream, sink) = AsyncStream<SkyRealtimeEvent>.makeStream()
        self.sink = sink
        let (announcements, announce) = AsyncStream<String>.makeStream()
        bridges = [
            Task {
                for await event in decisions {
                    switch event {
                    case .action(let id, let action): sink.yield(.action(id, action))
                    case .transcript(let text):
                        sink.yield(.transcript(text))
                        announce.yield(text)
                    case .failed: sink.yield(.failed)
                    }
                }
                announce.finish()
            },
            Task {
                for await text in announcements { await voice.speak(text) }
            },
            Task {
                for await event in speech {
                    switch event {
                    case .audio(let pcm): sink.yield(.audio(pcm))
                    case .speechStarted: sink.yield(.speechStarted)
                    case .user(let text):
                        sink.yield(.user(text))
                        await vision.steer(text, frame: nil)
                    }
                }
            }
        ]
        return stream
    }

    func sendAudio(_ pcm16: Data) async {
        await voice.appendAudio(pcm16)
    }

    func sendFrame(_ jpeg: Data, tail: Bool) async {
        await vision.onLiveFrame(jpeg)
    }

    func beginAction() {}

    func authorizeSend(_ recipients: [SkyAuthorizedSendRecipient]) async throws {
        try await vision.authorizeSend(recipients)
    }

    func steer(_ text: String, frame: Data?) async {
        await vision.steer(text, frame: frame)
    }

    func answer(_ id: String, record: SkyHarnessActionRecord, frame: Data?) async {
        await vision.answer(id, record: record, frame: frame)
    }

    func close() async {
        for task in bridges { task.cancel() }
        sink?.finish()
        sink = nil
        await voice.close()
        for task in bridges { await task.value }
        bridges.removeAll()
        await vision.close()
    }
}
