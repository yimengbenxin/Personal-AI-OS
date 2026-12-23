import AppKit
import AVFoundation
import Combine

struct DesktopSilentTestConfig: Equatable, Sendable {
    let socketPath: String
    let outDir: URL

    static func fromArguments(_ args: [String] = ProcessInfo.processInfo.arguments) -> Self? {
        func path(_ flag: String) -> String? {
            guard let i = args.firstIndex(of: flag), i + 1 < args.count, args[i + 1].hasPrefix("/") else { return nil }
            return args[i + 1]
        }
        guard let socket = path("--silent-test-socket"), let out = path("--silent-test-out") else { return nil }
        return Self(socketPath: socket, outDir: URL(fileURLWithPath: out, isDirectory: true))
    }

    var store: URL { outDir.appendingPathComponent("store", isDirectory: true) }
    func prepare(_ directory: URL) throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let fd = open(directory.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
        guard fd >= 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno)!) }
        defer { close(fd) }
        guard fchmod(fd, 0o700) == 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno)!) }
    }
}

private typealias Payload = [String: Any]

final class SilentTestEvents: @unchecked Sendable {
    private let lock = NSLock()
    private let file: FileHandle
    private let clock = ISO8601DateFormatter()

    init(config: DesktopSilentTestConfig) throws {
        try config.prepare(config.outDir)
        let fd = open(config.outDir.appendingPathComponent("events.jsonl").path, O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW, 0o600)
        guard fd >= 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno)!) }
        file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        clock.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    }

    func append(_ event: [String: Any]) {
        lock.withLock {
            var row = event
            row["timestamp"] = clock.string(from: Date())
            do { try file.write(contentsOf: JSONSerialization.data(withJSONObject: row) + [10]) }
            catch { NSLog("Silent test event write failed: %@", error.localizedDescription) }
        }
    }
}

@MainActor final class DesktopSilentTestHarness {
    static func hasOtherRunningInstance(bundleIdentifier: String? = Bundle.main.bundleIdentifier, currentPID: pid_t = getpid()) -> Bool {
        guard let bundleIdentifier else { return false }
        return NSRunningApplication.runningApplications(withBundleIdentifier: bundleIdentifier).contains { $0.processIdentifier != currentPID }
    }

    private let config: DesktopSilentTestConfig
    private let model: DesktopAppModel
    private let bridge: DesktopSilentAudioBridge
    private let onQuit: () -> Void
    private var listener: DispatchSourceRead?
    private var boundSocket = stat()
    private var clients: [Int32: DispatchIO] = [:]
    private var observation: AnyCancellable?
    private var last: NSDictionary?
    private var shutdown: Task<Void, Never>?

    init(config: DesktopSilentTestConfig, model: DesktopAppModel, bridge: DesktopSilentAudioBridge, onQuit: @escaping () -> Void) {
        self.config = config; self.model = model; self.bridge = bridge; self.onQuit = onQuit
    }

    func start() throws {
        let path = config.socketPath
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
        let bytes = Array(path.utf8) + [0]
        guard bytes.count <= MemoryLayout.size(ofValue: address.sun_path) else { throw POSIXError(.ENAMETOOLONG) }
        withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: bytes) }
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno)!) }
        defer { if listener == nil { close(fd) } }
        let size = socklen_t(address.sun_len)
        try withUnsafePointer(to: &address) { pointer in
            try pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { addr in
                var info = stat()
                if lstat(path, &info) == 0 {
                    guard info.st_mode & S_IFMT == S_IFSOCK, info.st_uid == geteuid(),
                          connect(fd, addr, size) == -1, errno == ECONNREFUSED, unlink(path) == 0
                    else { throw POSIXError(.EADDRINUSE) }
                }
                guard Darwin.bind(fd, addr, size) == 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno)!) }
            }
        }
        guard lstat(path, &boundSocket) == 0, chmod(path, 0o600) == 0, fcntl(fd, F_SETFL, O_NONBLOCK) == 0, listen(fd, SOMAXCONN) == 0 else {
            let failure = POSIXError(POSIXErrorCode(rawValue: errno)!)
            unlink(path); throw failure
        }
        let source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: .main)
        source.setCancelHandler { close(fd) }
        source.setEventHandler { [weak self] in
            guard let self else { return }
            let peer = accept(fd, nil, nil)
            guard peer >= 0 else { return }
            self.serve(peer)
        }
        listener = source
        source.resume()
        // All @Published properties and the manual callSnapshot signal fire before mutation.
        observation = model.objectWillChange.receive(on: DispatchQueue.main).sink { [weak self] in self?.observe() }
        observe()
    }

    private func serve(_ peer: Int32) {
        var uid: uid_t = 0, gid: gid_t = 0
        guard getpeereid(peer, &uid, &gid) == 0, uid == geteuid() else { close(peer); return }
        let io = DispatchIO(type: .stream, fileDescriptor: peer, queue: .main) { _ in close(peer) }
        clients[peer] = io
        let (chunks, input) = AsyncStream<Data>.makeStream()
        io.setLimit(lowWater: 1)
        io.read(offset: 0, length: Int.max, queue: .main) { done, bytes, _ in
            if let bytes { input.yield(Data(bytes)) }
            if done { input.finish() }
        }
        Task {
            defer { clients.removeValue(forKey: peer)?.close(flags: .stop) }
            var buffer = Data()
            for await chunk in chunks {
                buffer.append(chunk)
                while let end = buffer.firstIndex(of: 10) {
                    guard listener != nil, shutdown == nil else { return }
                    let response = await handle(buffer[..<end])
                    buffer.removeSubrange(...end)
                    do {
                        let line = try JSONSerialization.data(withJSONObject: response) + [10]
                        let bytes = line.withUnsafeBytes { DispatchData(bytes: $0) }
                        let result = await withCheckedContinuation { continuation in
                            io.write(offset: 0, data: bytes, queue: .main) { done, _, error in
                                if done { continuation.resume(returning: error) }
                            }
                        }
                        if response["op"] as? String == "quit" { await silentShutdown(); onQuit(); return }
                        if result != 0 { return }
                    } catch { return }
                }
            }
        }
    }

    func stop() {
        observation = nil
        for io in clients.values { io.close(flags: .stop) }
        clients.removeAll()
        if let listener {
            listener.cancel(); self.listener = nil
            var current = stat()
            if lstat(config.socketPath, &current) == 0, current.st_ino == boundSocket.st_ino, current.st_dev == boundSocket.st_dev {
                unlink(config.socketPath)
            }
        }
    }

    func silentShutdown() async {
        if let shutdown { return await shutdown.value }
        let task = Task {
            await model.shutdownSilentTestSession()
            bridge.uninstall()
            stop()
        }
        shutdown = task
        await task.value
    }
}

extension DesktopSilentTestHarness {
    private struct Request: Decodable {
        let op: String
        let video, muted, clear: Bool?
        let mode, path, text: String?
        let sample_rate, limit: Int?
    }

    private func handle(_ data: Data) async -> Payload {
        func failure(_ code: String, _ message: String) -> Payload {
            ["ok": false, "error_code": code, "message": message]
        }
        let request: Request
        do { request = try JSONDecoder().decode(Request.self, from: data) }
        catch DecodingError.dataCorrupted { return failure("INVALID_JSON", "Expected one JSON object per line.") }
        catch { return failure("INVALID_ARGUMENT", "Missing op or invalid field type.") }
        var result: Payload = ["ok": true, "op": request.op]
        do {
            switch request.op {
            case "sky_harness_status":
                result["status"] = try await JSONSerialization.jsonObject(with: model.skyHarness.snapshot())
            case "sky_harness_inject_text":
                guard let text = request.text else { return failure("INVALID_ARGUMENT", "Expected text.") }
                try await model.skyHarness.injectText(text)
            case "status", "state.snapshot":
                let limit = request.limit ?? 50
                guard limit >= 0 else { return failure("INVALID_ARGUMENT", "Expected a nonnegative limit.") }
                result.merge(snapshot(limit: request.op == "status" ? nil : limit)) { _, value in value }
            case "call.start", "call.end", "call.stop", "call.mode", "call.mute":
                guard let engine = model.callEngine else { return failure("NOT_CONNECTED", "No call engine.") }
                switch request.op {
                case "call.start":
                    let video = request.video ?? false
                    guard permitted(video: video) else { return failure("PERMISSION_REQUIRED", "Allow media access before testing.") }
                    result["started"] = try await engine.start(video: video)
                case "call.end": try await engine.end()
                case "call.stop": result["confirmed"] = await engine.stop().confirmed
                case "call.mode":
                    let raw = request.mode ?? ""
                    let aliases: [String: CallConversationMode] = ["full_duplex": .chat, "half_duplex": .thinking]
                    guard let mode = aliases[raw] ?? CallConversationMode(rawValue: raw), mode != .unknown else {
                        return failure("INVALID_ARGUMENT", "Unknown conversation mode.")
                    }
                    try await engine.setConversationMode(mode)
                default:
                    guard let muted = request.muted else { return failure("INVALID_ARGUMENT", "Expected muted.") }
                    guard muted || permitted(video: false) else { return failure("PERMISSION_REQUIRED", "Allow microphone access before testing.") }
                    try await engine.setMuted(muted)
                }
            case "audio.inject":
                guard let path = request.path, FileManager.default.fileExists(atPath: path) else {
                    return failure("FILE_NOT_FOUND", "Expected an existing audio file.")
                }
                let info = try bridge.injectPCM(fileURL: URL(fileURLWithPath: path), sampleRate: request.sample_rate, clear: request.clear ?? false)
                result["samples"] = info.samples; result["sample_rate"] = info.sampleRate; result["queued_ms"] = info.queuedMs
                bridge.eventsSink(["event": "audio_inject", "samples": info.samples, "queued_ms": info.queuedMs])
            case "audio.clear": result["cleared_samples"] = bridge.clearQueue()
            case "hold.start":
                guard model.connected else { return failure("NOT_CONNECTED", "No voice session.") }
                guard permitted(video: false) else { return failure("PERMISSION_REQUIRED", "Allow microphone access before testing.") }
                await model.holdStart()
            case "hold.end": await model.holdEnd()
            case "hold.cancel": await model.holdCancel()
            case "chat.send":
                guard let text = request.text, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                    return failure("INVALID_ARGUMENT", "Expected nonempty text.")
                }
                guard !model.sending else { return failure("BUSY", "Send in progress.") }
                model.composer.text = text
                await model.send()
            case "quit": break
            default: return failure("UNKNOWN_OP", "Unknown operation.")
            }
            return result
        } catch { return failure("OP_FAILED", DesktopUserFacingError.message(error)) }
    }

    private func permitted(video: Bool) -> Bool {
        AVCaptureDevice.authorizationStatus(for: .audio) == .authorized &&
            (!video || AVCaptureDevice.authorizationStatus(for: .video) == .authorized)
    }

    private func observe() {
        var state = snapshot(limit: 50)
        state["event"] = "state"
        guard last != state as NSDictionary else { return }
        last = state as NSDictionary
        bridge.eventsSink(state)
    }

    private func snapshot(limit: Int?) -> Payload {
        let call = model.call, voice = model.voiceStatus
        var state: Payload = [
            "connected": model.connected, "connection_label": model.connectionLabel, "paired": model.pairing != nil,
            "device_id": model.pairing?.deviceID as Any, "origin": model.pairing?.origin as Any, "error": model.error as Any,
            "call_id": call.id as Any, "call_state": call.state, "call_mode": call.conversationMode?.rawValue as Any,
            "call_speaking": voice.phase == .speaking, "call_listening": voice.phase == .listening,
            "voice_status_title": model.voiceStatusTitle, "listening": model.listening, "listening_text": model.listeningText,
            "voice_feedback": model.voiceFeedback, "queued_audio_ms": bridge.queuedMilliseconds(),
            "timeline_count": model.timeline.count, "activities_count": model.activities.count,
            "confirmations_count": model.confirmations.count, "voice_confirmations_count": model.voiceConfirmations.count,
            "host_side_services_enabled": model.hostSideServicesEnabled, "out_dir": config.outDir.path
        ]
        guard let limit else { return state }
        state["timeline"] = model.timeline.suffix(limit).map { item -> Payload in
            ["id": item.id, "seq": item.seq as Any, "kind": item.kind.rawValue, "text": item.text,
             "via": item.via as Any, "delivery": item.delivery?.rawValue as Any, "date": item.date.ISO8601Format()]
        }
        state["activities"] = model.activities.suffix(limit).map { item -> Payload in
            ["id": item.id, "state": item.card.state.rawValue, "summary": item.card.summary,
             "step_summary": item.card.step_summary as Any, "processed_event_id": item.processedEventID]
        }
        state["confirmations"] = model.confirmations.map { item -> Payload in
            ["id": item.id, "kind": item.kind, "text": item.text as Any, "answer_on": item.answer_on, "expires_in_ms": item.expires_in_ms]
        }
        state["voice_confirmations"] = model.voiceConfirmations.map { item -> Payload in
            ["id": item.id, "event_id": item.eventID, "kind": item.kind as Any, "text": item.text as Any,
             "purpose": item.purpose as Any, "deadline": item.deadline.ISO8601Format()]
        }
        return state
    }
}
