import AppKit
import MCP

public actor SkyHarnessAgent {
    private let ports: SkyHarnessDependencies
    private var status = SkyHarnessStatusPayload()
    private var startup: Task<Void, Error>?
    private var shutdown: Task<Void, Error>?
    private var workers: [Task<Void, Never>] = []
    private var eventArchive: Task<Void, Error>?
    private var eventPending: AsyncStream<EventItem>.Continuation?
    private var videoArchive: Task<Void, Error>?, audioArchive: Task<Void, Error>?
    private var videoPending: AsyncStream<MediaItem>.Continuation?, audioPending: AsyncStream<MediaItem>.Continuation?
    private var actionQueue: AsyncStream<(String, SkyDesktopAction)>.Continuation?
    private var monitor: SkyEscapeMonitor?
    private var mutedCall: String?
    private var lastEscape: TimeInterval = -.infinity
    private var latest: Data?
    private var latestTarget: SkyCapturedTarget?
    private var frameGeneration: UInt64 = 0
    private var h264Buffer = Data()
    private var h264Frames = 0
    private var firstVideoFlushed = false
    private var lastVideoFlush: TimeInterval = 0
    private var pcm = Data()
    private var sequence = 0
    private var sync: SkyHarnessL5SyncConfig?
    private var videoRef: String?, audioRef: String?
    private var now: TimeInterval { ProcessInfo.processInfo.systemUptime }

    init(_ ports: SkyHarnessDependencies) { self.ports = ports }

    public init(cua: EmbeddedCUA, audio: SkyAudioIOPort, floor: SkyCallFloorHostPort,
                pairing: @escaping @Sendable () async -> (String, String)?) {
        let model: SkyRealtimeModelPort = ProcessInfo.processInfo.environment["YIMI_SKY_LEGACY_OMNI"] == "1"
            ? QwenOmniRealtimeAdapter() : DualTrackSkyModelAdapter()
        ports = SkyHarnessDependencies(model: model, screen: SkyScreenStreamCapture(),
            audio: audio, actions: EmbeddedCUAActionAdapter(host: cua), sync: SkyL5SyncClient(pairing: pairing), floor: floor)
    }

    public func snapshot() throws -> Data { try JSONEncoder().encode(status) }

    public func injectText(_ text: String) async throws {
        guard status.active, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { throw SkyFailure.invalid }
        try await steerModel(text)
        emit(.user_text, text)
    }

    private func steerModel(_ text: String) async throws {
        try await ports.model.steer(text, frame: latest)
    }

    private struct Control: Decodable {
        let harness_session_id, instruction, reason, summary: String?
        let authorized_send_recipient: SkyAuthorizedSendRecipient?
    }

    func call(_ name: String, _ args: [String: Value]) async throws -> Value {
        let data = try JSONEncoder().encode(args)
        do {
            if name == "sky_harness_start" {
                guard args["livekit_context"] != nil else { throw SkyFailure.invalid }
                try await start(JSONDecoder().decode(SkyHarnessLaunchContract.self, from: data))
                return try ToolContract.result(["status": "started", "harness_session_id": args["harness_session_id"]!])
            }
            let control = try JSONDecoder().decode(Control.self, from: data)
            if let id = control.harness_session_id, id != status.session?.harness_session_id { throw SkyFailure.missing }
            if name == "sky_harness_status" {
                var value = try JSONDecoder().decode(Value.self, from: snapshot()).objectValue!
                if status.session == nil { value["session"] = .null }
                return try ToolContract.result(.object(value))
            }
            guard let id = control.harness_session_id, status.active else { throw SkyFailure.missing }
            if name == "sky_harness_steer" {
                guard let instruction = control.instruction else { throw SkyFailure.invalid }
                if let recipient = control.authorized_send_recipient {
                    var recipients = status.authorized_send_recipients
                    if !recipients.contains(recipient) { recipients.append(recipient) }
                    try await ports.model.authorizeSend(recipients)
                    status.authorized_send_recipients = recipients
                }
                try await steerModel(instruction)
                return try ToolContract.result(["status": "steered", "harness_session_id": .string(id)])
            }
            try await finish(.completed, control.summary ?? control.reason ?? "")
            return try ToolContract.result(["status": "stopped", "harness_session_id": .string(id),
                "l5_event_refs": .array(status.l5_event_refs.map(Value.string)),
                "l5_video_refs": .array(status.l5_video_refs.map(Value.string)),
                "l5_audio_refs": .array(status.l5_audio_refs.map(Value.string))])
        } catch let error as SkyFailure { throw ToolFailure(error.rawValue, "电脑操作未完成") }
        catch is DecodingError { throw ToolFailure(SkyFailure.invalid.rawValue, "电脑操作参数无效") }
    }

    private func start(_ launch: SkyHarnessLaunchContract) async throws {
        defer { launch.model_grant.ephemeral_token.removeAll() }
        try Task.checkCancellation()
        guard startup == nil, shutdown == nil, !status.active else { throw SkyFailure.busy }
        let sync = launch.l5_sync
        guard launch.schema == "paios.sky_harness.launch.v1", launch.model_grant.provider == "dashscope",
              sync.event_endpoint == "/v1/sky-harness/events", sync.media_chunk_endpoint == "/v1/media/chunks",
              sync.harness_session_id == launch.harness_session_id, sync.conversation_session_id == launch.conversation_session_id,
              sync.call_id == launch.livekit_context?.call_id, launch.livekit_context?.owner_verified != false
        else { throw SkyFailure.invalid }
        status = SkyHarnessStatusPayload(session: .init(harness_session_id: sync.harness_session_id,
                                                       device_id: launch.device_id, status: "starting"))
        status.authorized_send_recipients = launch.authorized_send_recipients ?? []
        latestTarget = nil
        frameGeneration = 0
        h264Buffer = Data()
        h264Frames = 0
        firstVideoFlushed = false
        lastVideoFlush = 0
        lastEscape = -.infinity
        sequence = 0
        let task = Task { try await self.open(launch) }
        startup = task
        do {
            try await withTaskCancellationHandler(operation: { try await task.value }, onCancel: { task.cancel() })
            try Task.checkCancellation()
            guard status.active else { throw SkyFailure.missing }
            startup = nil
        } catch {
            try await finish(.failed, "")
            throw error
        }
    }

    private func open(_ launch: SkyHarnessLaunchContract) async throws {
        if let call = launch.livekit_context?.call_id {
            guard let floor = ports.floor else { throw SkyFailure.call }
            do { try await floor.setSkyMuted(true, callID: call) } catch { throw SkyFailure.call }
            mutedCall = call
        }
        try Task.checkCancellation()
        async let audioStart = ports.audio.start()
        let resolvedTarget = launch.target_app.map { SkyActionTarget.resolveBundleID($0) }
        async let screenStart = ports.screen.start(targetApp: resolvedTarget)
        async let modelStart = ports.model.connect(launch)
        let frames: AsyncThrowingStream<SkyScreenFrame, Error>
        do { frames = try await screenStart }
        catch let failure as SkyFailure { throw failure }
        catch { throw SkyFailure.capture }
        let (audio, events) = try await (audioStart, modelStart)
        try Task.checkCancellation()
        let sync = launch.l5_sync
        self.sync = sync
        videoRef = nil
        audioRef = nil
        let (eventQueue, eventSink) = AsyncStream<EventItem>.makeStream(bufferingPolicy: .bufferingOldest(120))
        eventPending = eventSink
        eventArchive = Task {
            do { try await self.drainEvents(eventQueue, sync) }
            catch {
                Task { try await self.finish(.failed, SkyFailure.sync.rawValue) }
                throw SkyFailure.sync
            }
        }
        func archive(video: Bool) -> (Task<Void, Error>, AsyncStream<MediaItem>.Continuation) {
            let (queue, sink) = AsyncStream<MediaItem>.makeStream(bufferingPolicy: .bufferingOldest(120))
            let task = Task {
                do { try await self.drainMedia(queue, video: video, sync: sync) }
                catch {
                    if Task.isCancelled || error is CancellationError { return }
                    Task { try await self.finish(.failed, SkyFailure.sync.rawValue) }
                    throw SkyFailure.sync
                }
            }
            return (task, sink)
        }
        (videoArchive, videoPending) = archive(video: true)
        (audioArchive, audioPending) = archive(video: false)
        let actions = AsyncStream<(String, SkyDesktopAction)>.makeStream()
        actionQueue = actions.continuation
        status.active = true
        status.session?.status = "active"
        let goal = launch.goal
        emit(.session_started, goal)
        if ports.screen is SkyScreenStreamCapture {
            monitor = await SkyEscapeMonitor { time in Task { await self.escape(at: time) } }
        }
        try Task.checkCancellation()
        run {
            for try await frame in frames {
                try Task.checkCancellation()
                try await self.accept(frame, goal: goal)
            }
            throw SkyFailure.capture
        }
        run {
            for await data in audio {
                try Task.checkCancellation()
                try await self.accept(data)
            }
            throw SkyFailure.audio
        }
        run {
            for await event in events {
                try Task.checkCancellation()
                try await self.receive(event)
            }
            throw SkyFailure.realtime
        }
        run {
            for await (id, action) in actions.stream {
                try Task.checkCancellation()
                try await self.perform(action, id: id)
            }
        }
    }

    private func run(_ operation: @escaping @Sendable () async throws -> Void) {
        workers.append(Task {
            do { try await operation() }
            catch where !Task.isCancelled {
                let failure = error as? SkyFailure ?? .realtime
                Task { try await self.finish(.failed, failure.rawValue) }
            } catch {}
        })
    }

    private func flushVideo(at time: TimeInterval) {
        enqueueMedia(h264Buffer, video: true, time: time)
        h264Buffer = Data()
        h264Frames = 0
        lastVideoFlush = time
    }

    private func accept(_ frame: SkyScreenFrame, goal: String) async throws {
        frameGeneration += 1
        latest = frame.jpeg
        latestTarget = frame.target
        let time = now
        if !firstVideoFlushed {
            firstVideoFlushed = true
            lastVideoFlush = time
            enqueueMedia(frame.h264, video: true, time: time)
            try await steerModel(goal)
            let interval = SkyFramePacingPolicy().interval
            run {
                while !Task.isCancelled {
                    try await Task.sleep(for: .seconds(interval))
                    try await self.tick()
                }
            }
        } else {
            h264Buffer.append(frame.h264)
            h264Frames += 1
            if h264Frames >= 40 || h264Buffer.count >= 512_000 || time - lastVideoFlush >= 10 {
                flushVideo(at: time)
            }
        }
    }

    private func accept(_ data: Data) async throws {
        pcm.append(data)
        if pcm.count >= 320_000 {
            enqueueMedia(pcm, video: false, time: now)
            pcm = Data()
        }
        try await ports.model.sendAudio(data)
    }

    private func tick(tail: Bool = false) async throws {
        if let latest { try await ports.model.sendFrame(latest, tail: tail) }
    }

    private func receive(_ event: SkyRealtimeEvent) async throws {
        switch event {
        case .failed: throw SkyFailure.realtime
        case .audio(let data): try await ports.audio.playPCM16(data, sampleRate: 24000)
        case .speechStarted: await ports.audio.interruptPlayback()
        case .speechStopped:
            try await tick(tail: true)
            try await ports.model.steer("", frame: nil)
        case .user(let text): emit(.user_utterance, text)
        case .transcript(let text): emit(.assistant_utterance, text)
        case .action(let id, let action): actionQueue?.yield((id, action))
        }
    }

    private func perform(_ action: SkyDesktopAction, id: String) async throws {
        let bundle = SkyActionTarget.resolveBundleID(action.target.bundle_id)
        let resolved = SkyDesktopAction(tool: action.tool,
            target: SkyActionTarget(bundle_id: bundle, x: action.target.x, y: action.target.y),
            to_x: action.to_x, to_y: action.to_y, direction: action.direction, amount: action.amount,
            text: action.text, key: action.key)
        let denied: SkyFailure?
        if [ports.ownID, "com.apple.SecurityAgent", "com.apple.LocalAuthentication.UIAgent"]
            .contains(where: { $0?.caseInsensitiveCompare(bundle) == .orderedSame }) { denied = .protected }
        else { denied = nil }

        var failure = denied
        var after: Data?
        if denied == nil {
            guard latest != nil else { throw SkyFailure.capture }
            await ports.model.beginAction()
            try Task.checkCancellation()
            do { try await ports.actions.execute(resolved, capturedTarget: latestTarget) }
            catch { failure = error as? SkyFailure ?? .action }
            try Task.checkCancellation()
            let refocus = failure == nil && (action.tool == .open_app || action.tool == .inspect) && latestTarget?.bundleID != bundle
            if refocus { await ports.screen.focusTarget(bundle) }
            if failure == nil, refocus || (action.tool != .inspect && action.tool != .wait) {
                if !refocus { try await Task.sleep(for: .milliseconds(150)) }
                let afterActionGen = frameGeneration
                let deadline = ContinuousClock.now + .milliseconds(450)
                while refocus ? latestTarget?.bundleID != bundle : frameGeneration == afterActionGen, ContinuousClock.now < deadline {
                    try Task.checkCancellation()
                    try await Task.sleep(until: min(deadline, .now + .milliseconds(15)), clock: .continuous)
                }
            }
            after = latest
        }
        let record = SkyHarnessActionRecord(tool: action.tool.rawValue, target: bundle,
            outcome: denied != nil ? .blocked : failure == nil ? .ok : .failed, detail: failure?.rawValue)
        emit(.action_executed, action.tool.rawValue, action: record)
        if denied == nil { emit(.screen_checkpoint, bundle) }
        try await ports.model.answer(id, record: record, frame: after)
    }

    func escape(at time: TimeInterval) async {
        if time - lastEscape <= 0.5 { await halt() }
        lastEscape = time
    }

    func halt(paused: Bool = false) async {
        do { try await finish(paused ? .paused : .cancelled, "") }
        catch { status.session?.status = (error as? SkyFailure ?? .sync).rawValue }
    }

    private func finish(_ final: SkyHarnessEvent.Final, _ summary: String) async throws {
        if let shutdown { return try await shutdown.value }
        guard startup != nil || status.active else { return }
        let task = Task { try await self.close(final, summary) }
        shutdown = task
        defer { shutdown = nil }
        try await task.value
    }

    private func close(_ final: SkyHarnessEvent.Final, _ summary: String) async throws {
        startup?.cancel()
        _ = await startup?.result
        startup = nil
        status.active = false
        workers.forEach { $0.cancel() }
        actionQueue?.finish()
        actionQueue = nil
        await ports.model.close()
        await ports.audio.stop()
        await ports.screen.stop()
        await ports.actions.stop()
        await monitor?.remove()
        monitor = nil
        for task in workers { await task.value }
        workers = []
        latest = nil
        latestTarget = nil
        if !h264Buffer.isEmpty { flushVideo(at: now) }
        if !pcm.isEmpty { enqueueMedia(pcm, video: false, time: now); pcm = Data() }
        eventPending?.finish()
        eventPending = nil
        videoPending?.finish()
        audioPending?.finish()
        videoPending = nil
        audioPending = nil
        var failure: SkyFailure?
        if let call = mutedCall {
            do { try await ports.floor?.setSkyMuted(false, callID: call) } catch { failure = .call }
            mutedCall = nil
        }
        do { try await eventArchive?.value } catch { failure = .sync }
        eventArchive = nil
        let media = [videoArchive, audioArchive].compactMap { $0 }
        videoArchive = nil
        audioArchive = nil
        // A task group would still wait for an upload that ignores cancellation.
        let (results, done) = AsyncStream<Result<Void, Error>>.makeStream()
        for task in media { Task { done.yield(await task.result) } }
        let timeout = Task {
            try await Task.sleep(for: ports.mediaDrainTimeout)
            media.forEach { $0.cancel() }
            done.finish()
        }
        for await result in results.prefix(media.count) {
            if case .failure = result { failure = .sync }
        }
        timeout.cancel()
        if let sync {
            self.sync = nil
            do {
                try await publish(.session_ended, summary, at: Date(), final: failure == nil ? final : .failed, sync: sync)
            } catch { failure = .sync }
        }
        status.session?.status = failure?.rawValue ?? final.rawValue
        if let failure { throw failure }
    }

    private struct EventItem {
        let kind: SkyHarnessEvent.Kind
        let summary: String
        let at: Date
        let action: SkyHarnessActionRecord?
    }

    private struct MediaItem {
        let data: Data
        let time: TimeInterval
    }

    private func emit(_ kind: SkyHarnessEvent.Kind, _ summary: String, action: SkyHarnessActionRecord? = nil) {
        if case .dropped = eventPending?.yield(EventItem(kind: kind, summary: summary, at: Date(), action: action)) {
            Task { try await finish(.failed, SkyFailure.sync.rawValue) }
        }
    }

    private func enqueueMedia(_ data: Data, video: Bool, time: TimeInterval) {
        let pending = video ? videoPending : audioPending
        if case .dropped = pending?.yield(MediaItem(data: data, time: time)) {
            Task { try await finish(.failed, SkyFailure.sync.rawValue) }
        }
    }

    private func publish(_ kind: SkyHarnessEvent.Kind, _ summary: String, at: Date, action: SkyHarnessActionRecord? = nil,
                         final: SkyHarnessEvent.Final? = nil, sync: SkyHarnessL5SyncConfig) async throws {
        let event = SkyHarnessEvent(schema: "paios.sky_harness.event.v1", harness_session_id: sync.harness_session_id,
            seq: sequence, at: at.ISO8601Format(.init(includingFractionalSeconds: true)), kind: kind,
            summary: String(String.UnicodeScalarView(summary.unicodeScalars.prefix(2000))), action: action,
            l5_video_ref: videoRef, l5_audio_ref: audioRef, final_status: final)
        sequence += 1
        let ref = try await ports.sync.publish(event, to: sync.event_endpoint)
        status.recent_events = Array((status.recent_events + [event]).suffix(20))
        status.l5_event_refs.append(ref)
    }

    private func drainEvents(_ queue: AsyncStream<EventItem>, _ sync: SkyHarnessL5SyncConfig) async throws {
        for await item in queue {
            try await publish(item.kind, item.summary, at: item.at, action: item.action, sync: sync)
        }
    }

    private func drainMedia(_ queue: AsyncStream<MediaItem>, video: Bool, sync: SkyHarnessL5SyncConfig) async throws {
        let kind = video ? "visual" : "audio", epoch = sync.harness_session_id
        var seq = 0, from = 0
        let start = now
        for await item in queue {
            try Task.checkCancellation()
            let to = video ? max(from + 1, Int((item.time - start) * 1000)) : from + max(1, item.data.count / 32)
            let range = SkyHarnessMediaChunkPayload.Range(kind: "interval", timebase_id: "sky", stream_epoch: epoch,
                                                          start_ms: from, end_ms: to)
            let track = SkyHarnessMediaChunkPayload.Track(track_id: kind, modality: kind,
                format: video ? "h264" : "pcm_s16le:16000:1", seq: seq, stream_epoch: epoch, source_range: range)
            seq += 1
            from = to
            let payload = SkyHarnessMediaChunkPayload(harness_session_id: epoch, event_id: UUID().uuidString,
                captured_at: Date.now.ISO8601Format(.init(includingFractionalSeconds: true)), representation: "uploaded_original",
                media_type: kind, mime: video ? "video/h264" : "audio/pcm", payload_base64: item.data, track: track)
            let ref = try await ports.sync.upload(payload, to: sync.media_chunk_endpoint)
            try Task.checkCancellation()
            if video { videoRef = ref; status.l5_video_refs.append(ref) }
            else { audioRef = ref; status.l5_audio_refs.append(ref) }
        }
    }
}

@MainActor private final class SkyEscapeMonitor {
    private var tokens: [Any] = []
    init(escape: @escaping (TimeInterval) -> Void) {
        let handle: (NSEvent) -> Void = { event in
            if event.keyCode == 53, !event.isARepeat { escape(event.timestamp) }
        }
        tokens = [NSEvent.addGlobalMonitorForEvents(matching: .keyDown, handler: handle),
                  NSEvent.addLocalMonitorForEvents(matching: .keyDown) { handle($0); return $0 }].compactMap { $0 }
    }
    func remove() { tokens.forEach(NSEvent.removeMonitor) }
}
