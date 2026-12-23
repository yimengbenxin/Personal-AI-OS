import Foundation

struct SkyFramePacingPolicy: Codable {
    var fps = 2
    static let width = 1280, height = 720, maxBytes = 190_000
    var interval: TimeInterval { 1 / Double(min(4, max(1, fps))) }
}

struct SkyFramePacer {
    enum Command: Equatable {
        case appendAudio(Data), appendImage(Data), drop(String)
    }
    private static let liveCarrier = Data(count: 640)
    private static let commitCarrier = Data(count: 16000)
    let policy: SkyFramePacingPolicy
    private var lastAudio: TimeInterval?
    private var lastImage: TimeInterval?
    private var carrier: Data?

    init(policy: SkyFramePacingPolicy = .init()) { self.policy = policy }

    mutating func beginBlock() { carrier = Data() }

    mutating func audio(_ data: Data, at now: TimeInterval) -> [Command] {
        if carrier != nil {
            carrier?.append(data)
            guard let samples = carrier, samples.count > 16000 else { return [] }
            carrier = samples.suffix(16000)
            lastAudio = now
            return [.appendAudio(samples.dropLast(16000))]
        }
        lastAudio = now
        return [.appendAudio(data)]
    }

    mutating func heartbeat(at now: TimeInterval) -> [Command] {
        guard lastAudio.map({ now - $0 >= 30 }) ?? true else { return [] }
        return audio(Data(count: 3200), at: now)
    }

    mutating func live(_ frames: [Data], at now: TimeInterval, tail: Bool = false) -> [Command] {
        guard lastAudio != nil else { return [.drop("audio_not_started")] }
        guard carrier == nil, tail || lastImage.map({ now - $0 >= policy.interval }) ?? true else { return [] }
        let valid = frames.filter { !$0.isEmpty && $0.count <= SkyFramePacingPolicy.maxBytes }
        guard let first = valid.first else { return [.drop("invalid_frame")] }
        lastImage = now
        return valid.count > 1
            ? [.appendAudio(Self.liveCarrier), .appendImage(first), .appendAudio(Self.liveCarrier), .appendImage(valid.last!)]
            : [.appendAudio(Self.liveCarrier), .appendImage(first)]
    }

    mutating func steerBlock(_ frame: Data, at now: TimeInterval) throws -> [Command] {
        guard !frame.isEmpty && frame.count <= SkyFramePacingPolicy.maxBytes else { throw SkyFailure.capture }
        lastAudio = now
        lastImage = now
        return [.appendAudio(Self.commitCarrier), .appendImage(frame), .appendAudio(Self.commitCarrier)]
    }

    mutating func actionBlock(_ after: Data, at now: TimeInterval) throws -> [Command] {
        guard !after.isEmpty && after.count <= SkyFramePacingPolicy.maxBytes else { throw SkyFailure.capture }
        guard var samples = carrier else { throw SkyFailure.invalid }
        samples.append(Data(count: 16000 - samples.count))
        lastAudio = now
        lastImage = now
        carrier = nil
        return [.appendAudio(samples), .appendImage(after), .appendAudio(Self.commitCarrier)]
    }
}
