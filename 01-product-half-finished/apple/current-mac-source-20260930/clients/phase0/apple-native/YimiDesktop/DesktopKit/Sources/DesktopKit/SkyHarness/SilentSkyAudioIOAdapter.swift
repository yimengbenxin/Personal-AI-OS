import Foundation

public actor SilentSkyAudioIOAdapter: SkyAudioIOPort {
    private let capture: @Sendable () -> Data
    private let render: @Sendable (Data) -> Void
    private var pump: Task<Void, Never>?

    /// Pull one 20 ms mono PCM16 packet at 16 kHz. Render 24 kHz packets synchronously, without a playback queue.
    public init(capture: @escaping @Sendable () -> Data, render: @escaping @Sendable (Data) -> Void) {
        self.capture = capture
        self.render = render
    }

    public func start() -> AsyncStream<Data> {
        let (stream, sink) = AsyncStream<Data>.makeStream()
        pump = Task {
            defer { sink.finish() }
            while !Task.isCancelled {
                sink.yield(capture())
                do { try await Task.sleep(for: .milliseconds(20)) } catch { break }
            }
        }
        return stream
    }

    public func playPCM16(_ data: Data, sampleRate: Int) throws {
        guard pump != nil, sampleRate == 24000, !data.isEmpty, data.count.isMultiple(of: 2) else { throw SkyFailure.audio }
        render(data)
    }

    public func interruptPlayback() {}
    public func stop() { pump?.cancel(); pump = nil }
}
