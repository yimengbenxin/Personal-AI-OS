import Foundation
import Network
import XCTest
@testable import HealthKitExporter

@MainActor
final class WatchTalkClientTests: XCTestCase {
    private let credential = WatchCredential(version: 1, kind: "watch_credential", token: "fixture-watch",
        expires_at: "2099-01-01T00:00:00Z", server: "https://example.invalid",
        scope: WatchBindingScope(watch_device_id: "47ea18be-77ce-489d-aa00-d2343f7cbf94", pair_version: "1"))

    func testUnsatisfiedPathDoesNotBlockSuccessfulHTTPTransportTurn() async throws {
        let monitor = NWPathMonitor()
        XCTAssertEqual(monitor.currentPath.status, .unsatisfied)
        let recorder = TalkRecorder()
        let started = expectation(description: "recording started")
        recorder.onStart = { started.fulfill() }
        let transport = TalkTransport()
        let client = WatchTalkClient(credential: { self.credential }, recorder: recorder, transport: { try await transport.data(for: $0) })
        transport.handler = { request in
            let polling = request.httpMethod == "GET"
            let turn = polling ? request.url!.lastPathComponent : request.value(forHTTPHeaderField: "X-Watch-Turn-ID")!
            return (200, ["status": polling ? "replied" : "heard", "turn_id": turn, polling ? "text" : "heard": "在呢"])
        }
        let replied = expectation(description: "HTTP upload and turn wait succeeded")
        let observation = client.$state.sink { if $0.phase == .reply { replied.fulfill() } }
        defer { observation.cancel(); client.reset() }
        client.startByUser()
        await fulfillment(of: [started], timeout: 2)
        client.finishByUser()
        await fulfillment(of: [replied], timeout: 2)
        XCTAssertEqual(client.state.reply, "在呢")
        XCTAssertEqual(client.state.heard, "在呢")
        XCTAssertEqual(monitor.currentPath.status, .unsatisfied)
    }

    func testTransportFailuresOnUploadAndTurnWaitShowNetworkMessage() async {
        for failOnPoll in [false, true] {
            let recorder = TalkRecorder()
            let started = expectation(description: "recording started")
            recorder.onStart = { started.fulfill() }
            let transport = TalkTransport()
            let client = WatchTalkClient(credential: { self.credential }, recorder: recorder, transport: { try await transport.data(for: $0) })
            transport.handler = { request in
                if !failOnPoll || request.httpMethod == "GET" { throw URLError(.notConnectedToInternet) }
                return (200, ["status": "heard", "turn_id": request.value(forHTTPHeaderField: "X-Watch-Turn-ID")!, "heard": "你好"])
            }
            let failed = expectation(description: "transport failure surfaced")
            let observation = client.$state.sink { if $0.phase == .failure { failed.fulfill() } }
            defer { observation.cancel(); client.reset() }
            client.startByUser()
            await fulfillment(of: [started], timeout: 2)
            client.finishByUser()
            await fulfillment(of: [failed], timeout: 2)
            XCTAssertEqual(client.state.failureScreen, .network)
            XCTAssertEqual(client.state.failure, "连接中断。请重试，确认这句话的回复。")
            XCTAssertTrue(client.state.canRetry)
        }
    }

    func testMissingCredentialKeepsRegistrationFlowWithoutRecordingOrRequest() {
        let recorder = TalkRecorder()
        recorder.onStart = { XCTFail("Missing credential must not start recording") }
        let transport = TalkTransport()
        transport.handler = { _ in XCTFail("Missing credential must not send a request"); throw URLError(.cancelled) }
        var refreshed = false
        let client = WatchTalkClient(credential: { nil }, refreshCredential: { refreshed = true },
            recorder: recorder, transport: { try await transport.data(for: $0) })
        client.startByUser()
        XCTAssertEqual(client.state.failureScreen, .registration)
        XCTAssertEqual(client.state.failure, WatchTalkFailure.credential_missing.message)
        XCTAssertTrue(refreshed)
        XCTAssertFalse(client.state.canRetry)
    }

    func testWristDownKeepsReplyPollingActiveAndBlocksNewUserStart() async throws {
        let recorder = TalkRecorder()
        let started = expectation(description: "recording started")
        recorder.onStart = { started.fulfill() }
        let pollStarted = expectation(description: "poll started")
        let releasePoll = AsyncStream<Void>.makeStream()
        let transport = TalkTransport()
        let client = WatchTalkClient(credential: { self.credential }, recorder: recorder, transport: { request in
            if request.httpMethod == "GET" {
                pollStarted.fulfill()
                for await _ in releasePoll.stream { break }
            }
            return try await transport.data(for: request)
        })
        transport.handler = { request in
            let polling = request.httpMethod == "GET"
            let turn = polling ? request.url!.lastPathComponent : request.value(forHTTPHeaderField: "X-Watch-Turn-ID")!
            return (200, ["status": polling ? "replied" : "heard", "turn_id": turn, polling ? "text" : "heard": "放下手腕也能收到"])
        }
        let replied = expectation(description: "reply delivered while dimmed")
        let observation = client.$state.sink { if $0.phase == .reply { replied.fulfill() } }
        defer { observation.cancel(); client.reset() }
        client.startByUser()
        await fulfillment(of: [started], timeout: 2)
        client.finishByUser()
        await fulfillment(of: [pollStarted], timeout: 2)
        // Lowering the wrist sets dimmed=true while foreground remains true: polling must continue.
        client.setForeground(true, dimmed: true)
        releasePoll.continuation.yield(()); releasePoll.continuation.finish()
        await fulfillment(of: [replied], timeout: 2)
        XCTAssertEqual(client.state.reply, "放下手腕也能收到")
        // Starting a new recording while dimmed is ignored.
        client.startByUser()
        XCTAssertEqual(client.state.phase, .reply)
    }

    func testEmptyZeroMillisecondRecordingFailsWithoutEnteringUncertainRetryLoop() async throws {
        let recorder = TalkRecorder()
        recorder.audioResult = .success((Data(), 0))
        let started = expectation(description: "recording started")
        recorder.onStart = { started.fulfill() }
        let transport = TalkTransport()
        transport.handler = { _ in XCTFail("Invalid 0ms audio must never hit network"); throw URLError(.cancelled) }
        let client = WatchTalkClient(credential: { self.credential }, recorder: recorder, transport: { try await transport.data(for: $0) })
        let failed = expectation(description: "invalid audio failed cleanly")
        let observation = client.$state.sink { if $0.phase == .failure { failed.fulfill() } }
        defer { observation.cancel(); client.reset() }
        client.startByUser()
        await fulfillment(of: [started], timeout: 2)
        client.finishByUser()
        await fulfillment(of: [failed], timeout: 2)
        XCTAssertEqual(client.state.failureScreen, .microphone)
        XCTAssertEqual(client.state.failure, WatchTalkFailure.audio_invalid.message)
        XCTAssertFalse(client.state.canRetry)
        XCTAssertNil(client.state.utterance)
    }

}

@MainActor
private final class TalkRecorder: WatchUtteranceRecording {
    var onFinish: ((Result<(Data, Int), Error>) -> Void)?
    var onStart: (() -> Void)?
    var audioResult: Result<(Data, Int), Error> = .success((Data([1, 2, 3]), 1000))
    func requestPermission() async -> Bool { true }
    func start() throws { onStart?() }
    func finish(wristDown: Bool) { onFinish?(audioResult) }
    func cancel() {}
}

@MainActor
private final class TalkTransport {
    var handler: ((URLRequest) throws -> (Int, [String: String]))!
    func data(for request: URLRequest) async throws -> (Data, URLResponse) {
        let (status, body) = try handler(request)
        let reply = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: nil)!
        return (try JSONSerialization.data(withJSONObject: body), reply)
    }
}
