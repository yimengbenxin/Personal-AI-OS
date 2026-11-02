import Foundation
import Combine
import XCTest
@testable import PersonalAIOSWatch

final class WatchHistoryEpochTests: XCTestCase {
    @MainActor
    func testAcceptedHistoryClearsCompletedTalkBeforePublishingAndKeepsPairing() async throws {
        for fromContext in [true, false] {
            let store = WatchYimiStore(defaults: nil, credentials: HistoryCredentialVault())
            let scope = WatchBindingScope(watch_device_id: UUID().uuidString, pair_version: "1")
            let credential = WatchCredential(version: 1, kind: "watch_credential", token: "fixture-pair",
                expires_at: "2099-01-01T00:00:00Z", server: "https://synthetic.invalid", scope: scope)
            store.receiveContext(["yimi_state": try history(scope, 1, "a"),
                                  "watch_credential": try JSONEncoder().encode(credential)])
            let recorder = HistoryRecorder()
            let started = expectation(description: "recording")
            recorder.onStart = { started.fulfill() }
            let transport = HistoryTransport()
            let talk = WatchTalkClient(credential: { store.validCredential }, recorder: recorder,
                                       transport: { try await transport.data(for: $0) })
            store.onHistoryChange = { talk.reset() }
            transport.reply = { request, respond in
                let polling = request.httpMethod == "GET"
                respond(["status": polling ? "replied" : "heard",
                         "turn_id": polling ? request.url!.lastPathComponent : request.value(forHTTPHeaderField: "X-Watch-Turn-ID")!,
                         polling ? "text" : "heard": "old turn"])
            }
            let replied = expectation(description: "old reply visible")
            let turnObservation = talk.$state.sink { if $0.phase == .reply { replied.fulfill() } }
            talk.startByUser()
            await fulfillment(of: [started], timeout: 2)
            talk.finishByUser()
            await fulfillment(of: [replied], timeout: 2)
            XCTAssertEqual(talk.state.reply, "old turn")
            XCTAssertEqual(transport.requests.map(\.httpMethod), ["POST", "GET"])
            let stateObservation = store.$state.sink { state in
                if state?.rev == 2 { XCTAssertEqual(talk.state, WatchTalkState()) }
            }
            let incoming = try history(scope, 2, "b")
            if fromContext { store.receiveContext(["yimi_state": incoming]) }
            else { store.receiveMessageState(incoming) }
            XCTAssertEqual(talk.state, WatchTalkState())
            XCTAssertEqual(store.validCredential, credential)
            XCTAssertEqual(store.currentScope, scope)
            turnObservation.cancel(); stateObservation.cancel(); talk.reset()
        }
    }

    @MainActor
    func testAcceptedHistoryCancelsInFlightTalkButRejectedOrSameEpochDoesNot() async throws {
        for fromContext in [true, false] {
            let store = WatchYimiStore(defaults: nil, credentials: HistoryCredentialVault())
            let scope = WatchBindingScope(watch_device_id: UUID().uuidString, pair_version: "1")
            let credential = WatchCredential(version: 1, kind: "watch_credential", token: "fixture-pair",
                expires_at: "2099-01-01T00:00:00Z", server: "https://synthetic.invalid", scope: scope)
            store.receiveContext(["yimi_state": try history(scope, 10, "a"),
                                  "watch_credential": try JSONEncoder().encode(credential)])
            let recorder = HistoryRecorder()
            let started = expectation(description: "recording")
            recorder.onStart = { started.fulfill() }
            let transport = HistoryTransport()
            let talk = WatchTalkClient(credential: { store.validCredential }, recorder: recorder,
                                       transport: { try await transport.data(for: $0) })
            var resets = 0
            store.onHistoryChange = { resets += 1; talk.reset() }
            let pending = expectation(description: "old reply in flight")
            var reply: (() -> Void)?
            transport.reply = { request, respond in
                if request.httpMethod == "GET" {
                    respond(["status": "replied", "turn_id": request.url!.lastPathComponent, "text": "late reply"])
                    return
                }
                let id = request.value(forHTTPHeaderField: "X-Watch-Turn-ID")!
                reply = { respond(["status": "heard", "turn_id": id, "heard": "late old turn"]) }
                pending.fulfill()
            }
            talk.startByUser()
            await fulfillment(of: [started], timeout: 2)
            talk.finishByUser()
            await fulfillment(of: [pending], timeout: 2)
            func receive(_ data: Data) {
                if fromContext { store.receiveContext(["yimi_state": data]) }
                else { store.receiveMessageState(data) }
            }
            receive(try history(scope, 9, "b"))
            receive(try history(scope, 10, "b"))
            receive(try history(scope, 11, "a"))
            XCTAssertEqual(resets, 0)
            XCTAssertEqual(talk.state.phase, .thinking)
            let cancelled = expectation(description: "transport observes cancellation")
            transport.onCancellation = { cancelled.fulfill() }
            receive(try history(scope, 12, "b"))
            XCTAssertEqual(resets, 1)
            XCTAssertEqual(talk.state, WatchTalkState())
            await fulfillment(of: [cancelled], timeout: 2)
            let returned = expectation(description: "late transport result returned")
            transport.onReturn = { returned.fulfill() }
            reply?()
            await fulfillment(of: [returned], timeout: 2)
            await Task.yield()
            XCTAssertEqual(transport.requests.map(\.httpMethod), ["POST"])
            XCTAssertEqual(talk.state, WatchTalkState())
            XCTAssertEqual(store.validCredential, credential)
            talk.retryByUser()
            XCTAssertEqual(talk.state, WatchTalkState())
            talk.reset()
        }
    }

    private func history(_ scope: WatchBindingScope, _ revision: UInt64, _ epoch: Character) throws -> Data {
        try WatchYimiState(version: 1, kind: "yimi_state", rev: revision, link: .ok, scope: scope,
            latest: nil, question: nil, errands: [], care: nil, payment_pending: .init(count: 0, summary: ""),
            ride: nil, history_epoch: String(repeating: epoch, count: 32)).encodedStrict()
    }

    func testNewHistoryRetiresCachedReplyAndPendingWorkButKeepsPairingCredential() throws {
        let scope = WatchBindingScope(watch_device_id: UUID().uuidString, pair_version: "1")
        func state(_ revision: UInt64, _ epoch: String, latest: WatchYimiLatest? = nil) -> WatchYimiState {
            WatchYimiState(version: 1, kind: "yimi_state", rev: revision, link: .ok, scope: scope,
                latest: latest, question: nil, errands: [], care: nil,
                payment_pending: .init(count: 0, summary: ""), ride: nil, history_epoch: epoch)
        }
        let credential = WatchCredential(version: 1, kind: "watch_credential", token: "synthetic-pairing",
            expires_at: "2099-01-01T00:00:00Z", server: "https://synthetic.invalid", scope: scope)
        let old = state(1, String(repeating: "a", count: 32),
            latest: .init(card_id: "old", title: "依米", lines: ["synthetic history"],
                          created_at: "2026-10-25T00:00:00Z", kind: .message))
        var reducer = WatchStateReducer(state: old, credential: credential)
        try reducer.begin(.init(kind: .request, action: .stateRequest, requestID: "old-work",
                                sequence: 1, version: 1, args: .init()), scope: scope)
        let incoming = state(2, String(repeating: "b", count: 32))
        XCTAssertTrue(reducer.apply(try WatchYimiState.decodeStrict(incoming.encodedStrict()), fromContext: true))
        XCTAssertNil(reducer.state?.latest)
        XCTAssertTrue(reducer.pending.isEmpty)
        XCTAssertEqual(reducer.credential, credential)
        XCTAssertEqual(reducer.scope, scope)
    }
}

private final class HistoryCredentialVault: WatchCredentialStoring {
    private var data: Data?
    func load() throws -> Data? { data }
    func save(_ value: Data?) throws { data = value }
}

@MainActor
private final class HistoryRecorder: WatchUtteranceRecording {
    var onFinish: ((Result<(Data, Int), Error>) -> Void)?
    var onStart: (() -> Void)?
    func requestPermission() async -> Bool { true }
    func start() throws { onStart?() }
    func finish(wristDown: Bool) { onFinish?(.success((Data([1, 2, 3]), 1_000))) }
    func cancel() {}
}

@MainActor
private final class HistoryTransport {
    var reply: ((URLRequest, @escaping ([String: String]) -> Void) -> Void)!
    var onCancellation: (() -> Void)?
    var onReturn: (() -> Void)?
    private(set) var requests: [URLRequest] = []

    func data(for request: URLRequest) async throws -> (Data, URLResponse) {
        requests.append(request)
        let result = try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<(Data, URLResponse), Error>) in
                reply(request) { body in
                    let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
                    continuation.resume(returning: (try! JSONSerialization.data(withJSONObject: body), response))
                }
            }
        } onCancel: {
            Task { @MainActor in self.onCancellation?() }
        }
        onReturn?()
        return result
    }
}
