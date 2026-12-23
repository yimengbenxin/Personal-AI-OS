import CryptoKit
import Foundation

actor SkyVisionScheduler {
    private let transport: SkyVisionTransportPort
    private let maxInFlight: Int
    private let maxHistory: Int
    private var launch: SkyHarnessLaunchContract?
    private var instructions = ""
    private var sink: AsyncStream<SkyVisionEvent>.Continuation?
    private var displayGen: UInt64 = 0
    private var inFlight: [UUID: (gen: UInt64, task: Task<Void, Never>)] = [:]
    private var lastFrame: Data?
    private var lastDispatchedDigest: Data?
    private var actionPending = false
    private var waitingForUser = false
    private var history: [String] = []
    private var pendingActionSummary: String?
    private var decodeRetriedGen: UInt64?
    private var consecutiveErrors = 0

    init(transport: SkyVisionTransportPort, maxInFlight: Int = 2, maxHistory: Int = 30) {
        self.transport = transport
        self.maxInFlight = maxInFlight
        self.maxHistory = maxHistory
    }

    func connect(_ launch: SkyHarnessLaunchContract, token: String) async throws -> AsyncStream<SkyVisionEvent> {
        try await transport.configure(launch, token: token)
        self.launch = launch
        try authorizeSend(launch.authorized_send_recipients ?? [])
        let events = AsyncStream<SkyVisionEvent>.makeStream()
        sink = events.continuation
        return events.stream
    }

    func authorizeSend(_ recipients: [SkyAuthorizedSendRecipient]) throws {
        guard let launch else { throw SkyFailure.realtime }
        instructions = try launch.modelInstructions(authorized: recipients)
    }

    func steer(_ text: String, frame: Data?) {
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        append("User: \(text)")
        waitingForUser = false
        startTurn(text, frame: frame)
    }

    func answer(_ id: String, record: SkyHarnessActionRecord, frame: Data?) {
        let detail = record.detail.map { " " + $0 } ?? ""
        let action = pendingActionSummary ?? "\(record.tool)(\(record.target))"
        pendingActionSummary = nil
        append("[action] \(action) -> \(record.outcome.rawValue)\(detail)")
        startTurn(SkyDesktopAction.postActionCue, frame: frame)
    }

    private func describe(_ action: SkyDesktopAction) -> String {
        var parts = [action.target.bundle_id]
        if let x = action.target.x, let y = action.target.y { parts.append("@\(Int(x.rounded())),\(Int(y.rounded()))") }
        if let direction = action.direction { parts.append(direction) }
        if let key = action.key { parts.append("key=\(key)") }
        if let text = action.text { parts.append("text=\(text.prefix(24))") }
        return "\(action.tool.rawValue)(\(parts.joined(separator: " ")))"
    }

    private func append(_ entry: String) {
        history.append(entry)
        if history.count > maxHistory { history.removeFirst() }
    }

    private func startTurn(_ prompt: String, frame: Data?) {
        advance()
        actionPending = false
        if let frame { lastFrame = frame }
        guard let lastFrame else { return }
        lastDispatchedDigest = Data(SHA256.hash(data: lastFrame))
        dispatch(prompt, jpeg: lastFrame)
    }

    func onLiveFrame(_ jpeg: Data) {
        lastFrame = jpeg
        guard !actionPending, !waitingForUser, inFlight.count < maxInFlight else { return }
        let digest = Data(SHA256.hash(data: jpeg))
        guard digest != lastDispatchedDigest else { return }
        lastDispatchedDigest = digest
        dispatch("Current screen. Continue the goal using the confirmed history.", jpeg: jpeg)
    }

    private func advance() {
        displayGen += 1
        for request in inFlight.values { request.task.cancel() }
        inFlight.removeAll()
    }

    private func dispatch(_ prompt: String, jpeg: Data) {
        guard sink != nil else { return }
        let request = SkyVisionTurnRequest(instructions: instructions, history: history, prompt: prompt, jpeg: jpeg)
        let id = UUID()
        let task = Task {
            let result: SkyVisionTurnResult
            do {
                try Task.checkCancellation()
                result = try await transport.infer(request)
            } catch {
                guard inFlight.removeValue(forKey: id)?.gen == displayGen,
                      !(error is CancellationError), (error as? URLError)?.code != .cancelled else { return }
                consecutiveErrors += 1
                if consecutiveErrors == 3 { fail() }
                return
            }
            guard let gen = inFlight.removeValue(forKey: id)?.gen, gen == displayGen else { return }
            consecutiveErrors = 0
            switch result {
            case .empty:
                return
            case .transcript(let text):
                advance()
                waitingForUser = true
                append("Assistant: \(text)")
                sink?.yield(.transcript(text))
            case .action(let callID, let arguments, let text):
                advance()
                actionPending = true
                guard let action = try? JSONDecoder().decode(SkyDesktopAction.self, from: Data(arguments.utf8)) else {
                    guard decodeRetriedGen != gen else { return fail() }
                    decodeRetriedGen = displayGen
                    append("Invalid desktop_action arguments. Correct the tool and target fields.")
                    actionPending = false
                    dispatch(prompt, jpeg: jpeg)
                    return
                }
                pendingActionSummary = describe(action)
                if let text, !text.isEmpty {
                    append("Assistant: \(text)")
                    sink?.yield(.transcript(text))
                }
                sink?.yield(.action(callID, action))
            }
        }
        inFlight[id] = (displayGen, task)
    }

    private func fail() {
        advance()
        sink?.yield(.failed)
        sink?.finish()
        sink = nil
    }

    func close() async {
        advance()
        sink?.finish()
        sink = nil
        launch = nil
        instructions = ""
        lastFrame = nil
        lastDispatchedDigest = nil
        history.removeAll()
        pendingActionSummary = nil
        actionPending = false
        waitingForUser = false
        consecutiveErrors = 0
        await transport.close()
    }
}
