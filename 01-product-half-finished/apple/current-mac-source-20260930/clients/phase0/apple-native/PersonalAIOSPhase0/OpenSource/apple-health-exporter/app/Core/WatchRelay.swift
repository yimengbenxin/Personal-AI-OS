import Combine
import Foundation

/// A snapshot of the existing phone owners, never a second conversation or action authority.
struct WatchRelaySources {
    let ownerIdentity: String?
    let ownerPairingIdentity: String?
    let items: [YimiItem]
    let question: CentralQuestion?
    let errands: [CentralErrand]
    let care: CentralAmbientReply?
    let payments: [CentralPaymentCard]
    let serverReachable: Bool
    var ride: CentralRideFeedback? = nil
    var rideMetrics: WatchYimiRideMetrics? = nil
    var historyEpoch: String? = nil

    func state(revision: UInt64, scope: WatchBindingScope?, currentOwner: (String?, String?) -> Bool) -> WatchYimiState {
        let link: WatchYimiLink = scope == nil ? .watch_unregistered : serverReachable ? .ok : .server_unreachable
        let current = scope != nil && currentOwner(ownerIdentity, ownerPairingIdentity)
        let item = current ? items.last(where: { $0.kind == .her && !$0.isCallEndMarker }) : nil
        let latest = item.map { item in
            let message = AssistantNotificationMessage.assistantReply(identifier: item.id, text: item.text,
                privacy: item.privacy, locked: true, active: false)
            let text = AssistantNotificationCenter.content(for: message).body
            let kind: WatchYimiLatestKind = item.recordKind == .call ? .call : item.recordKind == .ambient ? .ambient : .message
            return WatchYimiLatest(card_id: item.id, title: "依米", lines: [String(text.prefix(600))],
                created_at: Self.timestamp(item.date), kind: kind)
        }
        let question = (current ? question : nil).map {
            WatchYimiQuestion(card_id: $0.id, question: $0.question, options: $0.options.map {
                WatchYimiOption(id: $0.id, label: $0.label, lines: $0.lines, recommended: $0.recommended)
            }, expires_at: $0.expiresAt)
        }
        let errands = (current ? errands : []).map { errand in
            return WatchYimiErrand(job_id: errand.id, title: errand.title, step: errand.step,
                max_steps: errand.maxSteps, state: WatchYimiErrandState(rawValue: errand.state)!,
                started_at: errand.startedAt.map(Self.timestamp))
        }
        let care = (current ? care : nil).map { WatchYimiCare(care_id: $0.id, text: $0.text) }
        let count = current ? payments.filter { $0.state.canDecide }.count : 0
        let state = WatchYimiState(version: 1, kind: "yimi_state", rev: revision, link: link, scope: scope,
            latest: latest, question: question, errands: errands, care: care,
            payment_pending: WatchYimiPaymentPending(count: count,
                summary: count == 0 ? "" : "有\(count)笔付款等你确认。" + AssistantNotificationCenter.watchPaymentReadOnlyBody),
            ride: current && (ride != nil || rideMetrics != nil) ? WatchYimiRide(
                hr_zone: ride?.hr_zone, text: ride?.text, max_hr_bpm: ride?.max_hr_bpm, metrics: rideMetrics, feedback_at: ride?.at) : nil,
            history_epoch: historyEpoch)
        return Self.fitWithinWireLimit(state)
    }

    private static func truncateUTF8(_ text: String, maxBytes: Int) -> String {
        AssistantCentralTextWire.truncateUTF8(text, maxBytes: maxBytes)
    }

    private static func fitsWireLimit(_ state: WatchYimiState) -> Bool {
        (try? JSONEncoder().encode(state).count).map { $0 <= WatchYimiState.maximumEncodedBytes } ?? false
    }

    private static func fitWithinWireLimit(_ state: WatchYimiState) -> WatchYimiState {
        if fitsWireLimit(state) { return state }
        func rebuilt(
            latest: WatchYimiLatest? = nil, keepLatest: Bool = true,
            question: WatchYimiQuestion? = nil, keepQuestion: Bool = true,
            errands: [WatchYimiErrand]? = nil,
            care: WatchYimiCare? = nil, keepCare: Bool = true,
            ride: WatchYimiRide? = nil, keepRide: Bool = true
        ) -> WatchYimiState {
            WatchYimiState(
                version: state.version, kind: state.kind, rev: state.rev, link: state.link, scope: state.scope,
                latest: keepLatest ? (latest ?? state.latest) : nil,
                question: keepQuestion ? (question ?? state.question) : nil,
                errands: errands ?? state.errands,
                care: keepCare ? (care ?? state.care) : nil,
                payment_pending: state.payment_pending,
                ride: keepRide ? (ride ?? state.ride) : nil,
                history_epoch: state.history_epoch
            )
        }
        func trimLatest(_ item: WatchYimiLatest?, maxBytes: Int) -> WatchYimiLatest? {
            item.map { WatchYimiLatest(card_id: $0.card_id, title: $0.title,
                lines: [String(truncateUTF8($0.lines.joined(separator: "\n"), maxBytes: maxBytes).prefix(600))],
                created_at: $0.created_at, kind: $0.kind) }
        }
        func trimCare(_ item: WatchYimiCare?, maxBytes: Int) -> WatchYimiCare? {
            item.map { WatchYimiCare(care_id: $0.care_id, text: truncateUTF8($0.text, maxBytes: maxBytes)) }
        }
        func trimRide(_ item: WatchYimiRide?, maxBytes: Int?) -> WatchYimiRide? {
            item.map { ride in
                WatchYimiRide(hr_zone: ride.hr_zone,
                    text: maxBytes.flatMap { limit in ride.text.map { truncateUTF8($0, maxBytes: limit) } },
                    max_hr_bpm: ride.max_hr_bpm, metrics: ride.metrics, feedback_at: ride.feedback_at)
            }
        }
        func trimQuestion(_ item: WatchYimiQuestion?, questionBytes: Int, labelBytes: Int, lineBytes: Int, maxLines: Int) -> WatchYimiQuestion? {
            item.map {
                WatchYimiQuestion(card_id: $0.card_id,
                    question: $0.question.map { truncateUTF8($0, maxBytes: questionBytes) },
                    options: $0.options.map { opt in
                        WatchYimiOption(id: opt.id, label: truncateUTF8(opt.label, maxBytes: labelBytes),
                            lines: Array(opt.lines.prefix(maxLines)).map { truncateUTF8($0, maxBytes: lineBytes) },
                            recommended: opt.recommended)
                    },
                    expires_at: $0.expires_at)
            }
        }
        func trimErrands(_ items: [WatchYimiErrand], maxCount: Int, titleBytes: Int) -> [WatchYimiErrand] {
            Array(items.prefix(maxCount)).map {
                WatchYimiErrand(job_id: $0.job_id, title: truncateUTF8($0.title, maxBytes: titleBytes),
                    step: $0.step, max_steps: $0.max_steps, state: $0.state, started_at: $0.started_at)
            }
        }

        let stage1 = rebuilt(
            latest: trimLatest(state.latest, maxBytes: 900),
            question: trimQuestion(state.question, questionBytes: 300, labelBytes: 120, lineBytes: 150, maxLines: 2),
            errands: trimErrands(state.errands, maxCount: 5, titleBytes: 180),
            care: trimCare(state.care, maxBytes: 600),
            ride: trimRide(state.ride, maxBytes: 300)
        )
        if fitsWireLimit(stage1) { return stage1 }

        let stage2 = rebuilt(
            latest: trimLatest(state.latest, maxBytes: 240),
            question: trimQuestion(state.question, questionBytes: 120, labelBytes: 60, lineBytes: 60, maxLines: 1),
            errands: trimErrands(state.errands, maxCount: 2, titleBytes: 80),
            care: trimCare(state.care, maxBytes: 180),
            ride: trimRide(state.ride, maxBytes: 120)
        )
        if fitsWireLimit(stage2) { return stage2 }

        var stage3 = rebuilt(
            latest: trimLatest(state.latest, maxBytes: 90),
            question: trimQuestion(state.question, questionBytes: 60, labelBytes: 36, lineBytes: 0, maxLines: 0),
            errands: trimErrands(state.errands, maxCount: 1, titleBytes: 48),
            care: trimCare(state.care, maxBytes: 90),
            ride: trimRide(state.ride, maxBytes: nil)
        )
        if fitsWireLimit(stage3) { return stage3 }
        for drop in [
            { stage3 = rebuilt(keepLatest: false, question: stage3.question, errands: stage3.errands, care: stage3.care, ride: stage3.ride) },
            { stage3 = rebuilt(keepLatest: false, question: stage3.question, errands: [], care: stage3.care, ride: stage3.ride) },
            { stage3 = rebuilt(keepLatest: false, question: stage3.question, errands: [], keepCare: false, ride: stage3.ride) },
            { stage3 = rebuilt(keepLatest: false, keepQuestion: false, errands: [], keepCare: false, ride: stage3.ride) }
        ] {
            drop()
            if fitsWireLimit(stage3) { return stage3 }
        }
        return stage3
    }

    private static func timestamp(_ date: Date) -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter.string(from: date)
    }
}

/// Owns only the Watch publication revision and the identity captured with that publication.
@MainActor
final class WatchRelay {
    private let sources: () -> WatchRelaySources
    private let isReachable: () -> Bool
    private let currentOwner: (String?, String?) -> Bool
    private let publish: (Data?, Data?) throws -> Void
    private let answerQuestion: (String, String) async -> Bool
    private let cancelErrand: (String, String) async -> Bool
    private let careSafe: (String) async -> Bool
    private let refreshCredential: () async throws -> Void
    private let defaults: UserDefaults
    private var projected: WatchRelaySources?
    private var lastState: WatchYimiState?
    private var bindingResolved = false
    private var scope: WatchBindingScope?
    private var bindingOwner: String?
    private var bindingPairing: String?
    private var credential: WatchCredential?
    private static let revisionKey = "paios.watch.yimi-state-revision.v2"

    init(sources: @escaping () -> WatchRelaySources, currentOwner: @escaping (String?, String?) -> Bool,
         publish: @escaping (Data?, Data?) throws -> Void,
         answerQuestion: @escaping (String, String) async -> Bool,
         cancelErrand: @escaping (String, String) async -> Bool,
         careSafe: @escaping (String) async -> Bool,
         refreshCredential: @escaping () async throws -> Void,
         defaults: UserDefaults = .standard, isReachable: @escaping () -> Bool = { true }) {
        self.sources = sources; self.currentOwner = currentOwner; self.publish = publish
        self.isReachable = isReachable
        self.answerQuestion = answerQuestion; self.cancelErrand = cancelErrand; self.careSafe = careSafe
        self.refreshCredential = refreshCredential; self.defaults = defaults
    }

    func observe(_ inputs: [AnyPublisher<Void, Never>], onFailure: @escaping (Error) -> Void) -> AnyCancellable {
        Publishers.MergeMany(inputs)
            .throttle(for: .milliseconds(250), scheduler: RunLoop.main, latest: true).sink { [weak self] in
            do { try self?.synchronize() } catch { onFailure(error) }
        }
    }

    func acceptsWorkoutSnapshot(_ scope: WatchBindingScope) -> Bool {
        guard bindingResolved, self.scope == scope, currentOwner(bindingOwner, bindingPairing) else { return false }
        let source = sources()
        return source.ownerIdentity == bindingOwner && source.ownerPairingIdentity == bindingPairing
    }

    /// A validated server receipt prepares the scope before credential issue; a reply then supplies its token.
    func projectBinding(_ authority: WatchCredentialAuthority?, credential: WatchCredential?) throws {
        let scope = authority?.scope
        if let credential, !bindingResolved || credential.scope != scope || self.scope != scope
            || !currentOwner(authority?.principal, authority?.pairingIdentity) {
            throw WatchCredentialError.staleAuthority
        }
        bindingOwner = authority?.principal
        bindingPairing = authority?.pairingIdentity
        self.scope = scope; self.credential = credential; bindingResolved = true
        do { try synchronize(force: true) }
        catch { self.credential = nil; throw error }
    }

    func synchronize(force: Bool = false) throws {
        guard bindingResolved, force || isReachable() else { return }
        let source = sources()
        let bindingOwner = bindingOwner, bindingPairing = bindingPairing
        let eligible: (String?, String?) -> Bool = { [currentOwner] principal, pairing in
            principal == bindingOwner && pairing == bindingPairing && currentOwner(principal, pairing)
        }
        let comparison = source.state(revision: 0, scope: scope, currentOwner: eligible)
        guard force || lastState != comparison || projected?.ownerIdentity != source.ownerIdentity
            || projected?.ownerPairingIdentity != source.ownerPairingIdentity else { return }
        let previous = defaults.dictionary(forKey: Self.revisionKey)
        let sameScope = previous != nil && previous?["watch_device_id"] as? String == scope?.watch_device_id
            && previous?["pair_version"] as? String == scope?.pair_version
        let revision = sameScope ? ((previous?["rev"] as? NSNumber)?.uint64Value ?? 0) + 1 : 1
        let state = source.state(revision: revision, scope: scope, currentOwner: eligible)
        let data: Data
        do { data = try state.encodedStrict() }
        catch {
            projected = nil; lastState = nil
            throw error
        }
        // Persist before publication so relaunch never rolls the Watch's monotonic revision back.
        var record: [String: Any] = ["rev": revision]
        if let scope { record["watch_device_id"] = scope.watch_device_id; record["pair_version"] = scope.pair_version }
        defaults.set(record, forKey: Self.revisionKey)
        try publish(data, credential.map { try JSONEncoder().encode($0) })
        projected = source; lastState = comparison
    }

    func handle(_ envelope: WatchLocalEnvelope) async -> Bool {
        guard let action = envelope.action, let args = envelope.args else { return false }
        do {
            try args.validate(for: action)
            switch action {
            case .stateRequest:
                try synchronize(force: true); return true
            case .credentialRefresh:
                try await refreshCredential(); return true
            case .cardAnswer, .errandStop, .careSafe:
                guard let projected, let scope, lastState?.scope == scope,
                      let identity = projected.ownerIdentity, let pairing = projected.ownerPairingIdentity,
                      identity == bindingOwner, pairing == bindingPairing, currentOwner(identity, pairing) else { return false }
                let live = sources()
                guard live.ownerIdentity == identity, live.ownerPairingIdentity == pairing else { return false }
                switch action {
                case .cardAnswer:
                    guard args.card_id == projected.question?.id, args.card_id == live.question?.id,
                          let card = live.question, card.deadline > Date(),
                          let option = args.option_id, card.options.contains(where: { $0.id == option }) else { return false }
                    return await answerQuestion(card.id, option)
                case .errandStop:
                    guard let id = args.job_id, projected.errands.contains(where: { $0.id == id }),
                          live.errands.contains(where: { $0.id == id }) else { return false }
                    return await cancelErrand(id, pairing)
                case .careSafe:
                    guard let id = args.care_id, projected.care?.id == id, live.care?.id == id else { return false }
                    return await careSafe(pairing)
                default: return false
                }
            case .requestVoiceSession, .stopCurrentSession: return false
            }
        } catch { return false }
    }
}
