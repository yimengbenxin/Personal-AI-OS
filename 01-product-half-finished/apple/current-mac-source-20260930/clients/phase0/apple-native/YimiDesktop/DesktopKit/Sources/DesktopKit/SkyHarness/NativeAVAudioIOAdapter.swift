import AVFoundation
import os

public actor NativeAVAudioIOAdapter: SkyAudioIOPort {
    private static let log = Logger(subsystem: "ai.yimi.desktop", category: "SkyHarness")
    private var engine: AVAudioEngine?
    private var player: AVAudioPlayerNode?
    private var input: AsyncStream<Data>.Continuation?
    private let authorized: () -> Bool

    public init() { authorized = { AVCaptureDevice.authorizationStatus(for: .audio) == .authorized } }
    init(authorized: @escaping () -> Bool) { self.authorized = authorized }

    static func makeConverter(from source: AVAudioFormat, to format: AVAudioFormat) -> AVAudioConverter? {
        guard let converter = AVAudioConverter(from: source, to: format) else { return nil }
        if source.channelCount > 1 { converter.channelMap = [0] }
        return converter
    }

    public func start() throws -> AsyncStream<Data> {
        guard authorized() else { throw SkyFailure.mic }
        do { return try startEngine(voiceProcessing: true) } catch {
            Self.log.warning("VPIO audio start failed, retrying without VPIO: \(String(describing: error), privacy: .public)")
            stop()
        }
        do { return try startEngine(voiceProcessing: false) } catch {
            Self.log.error("Fallback audio start failed: \(String(describing: error), privacy: .public)")
            stop(); throw SkyFailure.audio
        }
    }

    private func startEngine(voiceProcessing: Bool) throws -> AsyncStream<Data> {
        guard let format = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: false),
              let playback = AVAudioFormat(standardFormatWithSampleRate: 24000, channels: 1) else { throw SkyFailure.audio }
        let engine = AVAudioEngine(), player = AVAudioPlayerNode()
        engine.attach(player)
        engine.connect(player, to: engine.mainMixerNode, format: playback)
        let mic = engine.inputNode
        if voiceProcessing {
            try mic.setVoiceProcessingEnabled(true)
            try engine.outputNode.setVoiceProcessingEnabled(true)
        }
        engine.connect(engine.mainMixerNode, to: engine.outputNode, format: nil)
        let source = mic.outputFormat(forBus: 0)
        guard source.sampleRate > 0, source.channelCount > 0,
              let converter = Self.makeConverter(from: source, to: format) else { throw SkyFailure.audio }
        let (stream, sink) = AsyncStream<Data>.makeStream()
        mic.installTap(onBus: 0, bufferSize: 2048, format: source) { buffer, _ in
            let count = ceil(Double(buffer.frameLength) * 16000 / source.sampleRate)
            guard let pcm = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(count)) else {
                sink.finish()
                return
            }
            var supplied = false
            let status = converter.convert(to: pcm, error: nil) { _, state in
                if supplied { state.pointee = .noDataNow; return nil }
                supplied = true
                state.pointee = .haveData
                return buffer
            }
            if status == .error { sink.finish() }
            else if pcm.frameLength > 0 { sink.yield(Data(bytes: pcm.int16ChannelData![0], count: Int(pcm.frameLength) * 2)) }
        }
        self.engine = engine; self.player = player; input = sink
        engine.prepare()
        try engine.start()
        return stream
    }

    public func playPCM16(_ data: Data, sampleRate: Int) throws {
        guard let player, engine?.isRunning == true, sampleRate == 24000, !data.isEmpty, data.count.isMultiple(of: 2),
              let buffer = AVAudioPCMBuffer(pcmFormat: player.outputFormat(forBus: 0),
                                            frameCapacity: AVAudioFrameCount(data.count / 2)) else { throw SkyFailure.audio }
        buffer.frameLength = buffer.frameCapacity
        data.withUnsafeBytes { bytes in
            for i in 0..<Int(buffer.frameLength) {
                buffer.floatChannelData![0][i] = Float(bytes.loadUnaligned(fromByteOffset: i * 2, as: Int16.self)) / 32768
            }
        }
        player.scheduleBuffer(buffer)
        if !player.isPlaying { player.play() }
    }

    public func interruptPlayback() { player?.stop() }

    public func stop() {
        player?.stop()
        engine?.inputNode.removeTap(onBus: 0)
        engine?.stop()
        input?.finish()
        input = nil
        player = nil
        engine = nil
    }
}
