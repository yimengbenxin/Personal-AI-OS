import DesktopKit
import AVFAudio
import LiveKit

typealias SilentEventSink = @Sendable ([String: Any]) -> Void

final class SilentCallRingback: CallRingbackPlaying, @unchecked Sendable {
    private let lock = NSLock()
    private var active = false
    private let emit: SilentEventSink
    init(eventsSink: @escaping SilentEventSink) { emit = eventsSink }
    func start() { set(true) }
    func stop() { set(false) }
    private func set(_ value: Bool) {
        lock.withLock {
            guard active != value else { return }
            active = value
            emit(["event": "ringback", "active": value])
        }
    }
}

final class DesktopSilentAudioBridge: @unchecked Sendable {
    private final class Processor: NSObject, AudioCustomProcessingDelegate, @unchecked Sendable {
        var rate = 0
        let process: ([UnsafeMutablePointer<Float>], Int, Int) -> Void
        init(_ process: @escaping ([UnsafeMutablePointer<Float>], Int, Int) -> Void) { self.process = process }
        func audioProcessingInitialize(sampleRate: Int, channels: Int) { rate = sampleRate }
        func audioProcessingProcess(audioBuffer: LKAudioBuffer) {
            process((0..<audioBuffer.channels).map { audioBuffer.rawBuffer(forChannel: $0) },
                    audioBuffer.frames, rate > 0 ? rate : audioBuffer.frames * 100)
        }
        func audioProcessingRelease() { rate = 0 }
    }

    let outDir: URL
    let eventsSink: SilentEventSink
    let ringback: SilentCallRingback
    private lazy var captureDelegate = Processor { [unowned self] in processCapture(channels: $0, frames: $1, sampleRate: $2) }
    private lazy var renderDelegate = Processor { [unowned self] in processRender(channels: $0, frames: $1, sampleRate: $2) }
    private let lock = NSLock()
    private var clips: [(pcm: [Int16], rate: Int)] = []
    private var position = 0.0
    private var sequence = 0
    private let output = DispatchQueue(label: "ai.paios.silent.output")
    private var file: FileHandle?
    private var silence: Double?
    private var expiry: DispatchWorkItem?

    init(outDir: URL, eventsSink: @escaping SilentEventSink) {
        self.outDir = outDir; self.eventsSink = eventsSink
        ringback = SilentCallRingback(eventsSink: eventsSink)
    }

    var skyAudio: SilentSkyAudioIOAdapter {
        SilentSkyAudioIOAdapter(capture: { [self] in
            var samples = [Float](repeating: 0, count: 320)
            samples.withUnsafeMutableBufferPointer {
                processCapture(channels: [$0.baseAddress!], frames: $0.count, sampleRate: 16000)
            }
            return samples.map { Int16($0) }.withUnsafeBytes { Data($0) }
        }, render: { [self] data in
            // Keep the shared WAV on the LiveKit 48 kHz clock.
            var samples = data.withUnsafeBytes { bytes in
                bytes.bindMemory(to: Int16.self).flatMap { [Float($0), Float($0)] }
            }
            samples.withUnsafeMutableBufferPointer {
                processRender(channels: [$0.baseAddress!], frames: $0.count, sampleRate: 48000)
            }
        })
    }

    func install() {
        AudioManager.shared.capturePostProcessingDelegate = captureDelegate
        AudioManager.shared.renderPreProcessingDelegate = renderDelegate
    }

    func uninstall() {
        AudioManager.shared.capturePostProcessingDelegate = nil
        AudioManager.shared.renderPreProcessingDelegate = nil
        finalize()
    }

    func injectPCM(fileURL: URL, sampleRate: Int? = nil, clear: Bool = false) throws -> (samples: Int, sampleRate: Int, queuedMs: Int) {
        let pcm: [Int16], rate: Int
        switch fileURL.pathExtension.lowercased() {
        case "wav":
            let audio = try AVAudioFile(forReading: fileURL, commonFormat: .pcmFormatInt16, interleaved: true)
            guard audio.fileFormat.commonFormat == .pcmFormatInt16, audio.length > 0,
                  let frames = AVAudioFrameCount(exactly: audio.length),
                  let buffer = AVAudioPCMBuffer(pcmFormat: audio.processingFormat, frameCapacity: frames)
            else { throw CocoaError(.fileReadCorruptFile) }
            try audio.read(into: buffer)
            let channels = Int(buffer.format.channelCount), data = buffer.int16ChannelData![0]
            rate = Int(buffer.format.sampleRate)
            pcm = (0..<Int(buffer.frameLength)).map { frame in
                var sum = 0
                for channel in 0..<channels { sum += Int(data[frame * channels + channel]) }
                return Int16(sum / channels)
            }
        case "s16le":
            let bytes = try Data(contentsOf: fileURL)
            guard bytes.count.isMultiple(of: 2) else { throw CocoaError(.fileReadCorruptFile) }
            pcm = bytes.withUnsafeBytes { Array($0.bindMemory(to: Int16.self)) }
            rate = sampleRate ?? 16_000
        default: throw CocoaError(.fileReadUnsupportedScheme)
        }
        guard rate > 0, !pcm.isEmpty else { throw CocoaError(.fileReadCorruptFile) }
        return lock.withLock {
            if clear { clips.removeAll(); position = 0 }
            clips.append((pcm, rate))
            return (pcm.count, rate, remainingMs)
        }
    }

    private var remainingMs: Int {
        guard let first = clips.first else { return 0 }
        let seconds = clips.reduce(-position / Double(first.rate)) { $0 + Double($1.pcm.count) / Double($1.rate) }
        return Int((seconds * 1000).rounded())
    }
    func queuedMilliseconds() -> Int { lock.withLock { remainingMs } }
    func clearQueue() -> Int {
        lock.withLock {
            defer { clips.removeAll(); position = 0 }
            return clips.reduce(-Int(position)) { $0 + $1.pcm.count }
        }
    }

    func processCapture(channels: [UnsafeMutablePointer<Float>], frames: Int, sampleRate: Int) {
        lock.withLock {
            var frame = 0
            while frame < frames, let (pcm, rate) = clips.first {
                let start = position, offset = frame
                while frame < frames, position < Double(pcm.count) {
                    let i = Int(position), a = Float(pcm[i]), b = Float(pcm[min(i + 1, pcm.count - 1)])
                    let sample = a + (b - a) * Float(position - Double(i))
                    for channel in channels { channel[frame] = sample }
                    frame += 1
                    position = start + Double(frame - offset) * Double(rate) / Double(sampleRate)
                }
                if position >= Double(pcm.count) {
                    clips.removeFirst(); position = 0
                    if clips.isEmpty { output.async { [self] in eventsSink(["event": "audio_inject_drained"]) } }
                }
            }
            for channel in channels { channel.advanced(by: frame).update(repeating: 0, count: frames - frame) }
        }
    }

    func processRender(channels: [UnsafeMutablePointer<Float>], frames: Int, sampleRate: Int) {
        var peak: Float = 0
        let pcm = (0..<frames).map { frame in
            let sample = max(Float(Int16.min), min(Float(Int16.max), channels[0][frame]))
            peak = max(peak, abs(sample) / 32768)
            return Int16(sample).littleEndian
        }
        for channel in channels { channel.update(repeating: 0, count: frames) }
        output.async { [self, peak] in
            if peak >= AssistantCallPlaybackObserver.floor {
                if silence == nil { eventsSink(["event": "remote_audio_start", "peak": peak]) }
                silence = 0
                expiry?.cancel()
                let stop = DispatchWorkItem { [weak self] in self?.endSpeech() }
                expiry = stop
                output.asyncAfter(deadline: .now() + AssistantCallPlaybackObserver.release, execute: stop)
            } else if let elapsed = silence {
                silence = elapsed + Double(frames) / Double(sampleRate)
                if silence! >= AssistantCallPlaybackObserver.release { endSpeech() }
            }
            do {
                if file == nil {
                    let url = outDir.appendingPathComponent("remote-audio.wav")
                    var header = Data("RIFF    WAVEfmt ".utf8)
                    for value: UInt32 in [16, 0x00010001, UInt32(sampleRate), UInt32(sampleRate * 2), 0x00100002] {
                        withUnsafeBytes(of: value.littleEndian) { header.append(contentsOf: $0) }
                    }
                    header.append(contentsOf: "data    ".utf8)
                    try header.write(to: url, options: .atomic)
                    file = try FileHandle(forWritingTo: url)
                    try file?.seekToEnd()
                }
                try pcm.withUnsafeBytes { try file?.write(contentsOf: $0) }
            } catch { report(error) }
        }
    }

    private func endSpeech() {
        expiry?.cancel(); expiry = nil
        if silence != nil { silence = nil; eventsSink(["event": "remote_audio_stop"]) }
    }
    func finalize() {
        output.sync {
            endSpeech()
            guard let file else { return }
            self.file = nil
            do {
                let size = try file.offset()
                for offset: UInt64 in [4, 40] {
                    try file.seek(toOffset: offset)
                    try withUnsafeBytes(of: UInt32(size - offset - 4).littleEndian) { try file.write(contentsOf: $0) }
                }
                try file.close()
            } catch { report(error) }
        }
    }

    func recordCentralVoiceFile(_ source: URL) {
        let id = lock.withLock { sequence += 1; return sequence }
        let url = outDir.appendingPathComponent("central-voice-\(id)").appendingPathExtension(source.pathExtension)
        do {
            try Data(contentsOf: source).write(to: url, options: .atomic)
            eventsSink(["event": "central_voice", "path": url.path])
        } catch { report(error) }
    }
    private func report(_ error: Error) {
        eventsSink(["event": "error", "ok": false, "error_code": "AUDIO_WRITE", "message": error.localizedDescription])
    }
}
