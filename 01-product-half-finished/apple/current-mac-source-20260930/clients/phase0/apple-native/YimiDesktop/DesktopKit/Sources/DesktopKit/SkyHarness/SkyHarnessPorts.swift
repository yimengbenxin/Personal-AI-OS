import Foundation

enum SkyRealtimeEvent {
    case audio(Data), transcript(String), user(String), speechStarted, speechStopped
    case action(String, SkyDesktopAction), failed
}

protocol SkyRealtimeModelPort: Sendable {
    func connect(_ launch: SkyHarnessLaunchContract) async throws -> AsyncStream<SkyRealtimeEvent>
    func sendAudio(_ pcm16: Data) async throws
    func sendFrame(_ jpeg: Data, tail: Bool) async throws
    func beginAction() async
    func authorizeSend(_ recipients: [SkyAuthorizedSendRecipient]) async throws
    func steer(_ text: String, frame: Data?) async throws
    func answer(_ id: String, record: SkyHarnessActionRecord, frame: Data?) async throws
    func close() async
}

struct SkyVisionTurnRequest: Sendable {
    let instructions: String
    let history: [String]
    let prompt: String
    let jpeg: Data
}

enum SkyVisionTurnResult: Sendable {
    case action(callID: String, arguments: String, text: String?)
    case transcript(String)
    case empty
}

enum SkyVisionEvent: Sendable {
    case action(String, SkyDesktopAction), transcript(String), failed
}

protocol SkyVisionTransportPort: Sendable {
    func configure(_ launch: SkyHarnessLaunchContract, token: String) async throws
    func infer(_ request: SkyVisionTurnRequest) async throws -> SkyVisionTurnResult
    func close() async
}

enum SkyVoiceEvent: Sendable {
    case audio(Data), user(String), speechStarted
}

protocol SkyVoiceChannelPort: Sendable {
    func connect(_ launch: SkyHarnessLaunchContract, token: String) async -> AsyncStream<SkyVoiceEvent>
    func appendAudio(_ pcm16: Data) async
    func speak(_ text: String) async
    func close() async
}

struct SkyCapturedTarget: Equatable, Sendable {
    let bundleID: String
    let windowID: Int

    static func largestWindow<Window>(in windows: [Window], frame: (Window) -> CGRect) -> Window? {
        windows.filter { frame($0).width > 100 && frame($0).height > 100 }.max {
            let a = frame($0), b = frame($1)
            return a.width * a.height < b.width * b.height
        }
    }
}

struct SkyScreenFrame {
    let jpeg, h264: Data
    let target: SkyCapturedTarget?

    init(jpeg: Data, h264: Data, target: SkyCapturedTarget? = nil) {
        self.jpeg = jpeg
        self.h264 = h264
        self.target = target
    }
}

protocol SkyScreenCapturePort: Sendable {
    func start(targetApp: String?) async throws -> AsyncThrowingStream<SkyScreenFrame, Error>
    func focusTarget(_ bundleID: String) async
    func stop() async
}

public protocol SkyAudioIOPort: Sendable {
    func start() async throws -> AsyncStream<Data>
    func playPCM16(_ data: Data, sampleRate: Int) async throws
    func interruptPlayback() async
    func stop() async
}

protocol SkyActionExecutorPort: Sendable {
    func execute(_ action: SkyDesktopAction, capturedTarget: SkyCapturedTarget?) async throws
    func stop() async
}

protocol SkyL5SyncPort: Sendable {
    func upload(_ chunk: SkyHarnessMediaChunkPayload, to endpoint: String) async throws -> String
    func publish(_ event: SkyHarnessEvent, to endpoint: String) async throws -> String
}

@MainActor public protocol SkyCallFloorHostPort: AnyObject {
    func setSkyMuted(_ muted: Bool, callID: String) async throws
}

struct SkyHarnessDependencies {
    let model: SkyRealtimeModelPort
    let screen: SkyScreenCapturePort
    let audio: SkyAudioIOPort
    let actions: SkyActionExecutorPort
    let sync: SkyL5SyncPort
    weak var floor: SkyCallFloorHostPort?
    var ownID = Bundle.main.bundleIdentifier
    var mediaDrainTimeout: Duration = .seconds(4)
}
