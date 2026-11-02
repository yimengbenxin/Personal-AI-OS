import CryptoKit
import Foundation
import XCTest

/// RQ-131: the conversation cache survives a cold start; the launch reads it before anything can save over it.
@MainActor final class DesktopConversationCacheTests: XCTestCase {
    private let pairing: RealtimeDevicePairing = {
        let id = "01900000-0000-7000-8000-000000000001"
        let governance = RealtimeWireGovernance(purposeScopes: ["personal_assistant"], consentRecordRefs: [id], policyDecisionRefs: [id],
            purposeTokenRefs: [id], capabilityGrantRefs: [id])
        return RealtimeDevicePairing(schema: RealtimeDevicePairing.schema, origin: "https://example.test", deviceID: id,
            userID: "01900000-0000-7000-8000-000000000002", token: String(repeating: "t", count: 32), governance: governance,
            media: ["data"], pairedAt: "2026-10-17T00:00:00Z", deviceType: "mac", capabilities: ["display", "chat_ui", "desktop_tools"])
    }()

    /// One app launch: the real connect path, offline after the session start, then the quit-time save.
    private func launch(_ root: URL) async throws -> DesktopAppModel {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [OfflineURLProtocol.self]
        let session = URLSession(configuration: configuration)
        defer { session.invalidateAndCancel() }
        let secrets = CachePairingSecrets(data: try JSONEncoder().encode(pairing))
        let controller = try DesktopPairingController(store: DesktopPairingStore(pairingStore: secrets, recipientStore: secrets), session: session)
        let model = try DesktopAppModel(desktop: FakeDesktopControl(), pairingController: controller, storeURL: root,
            sleep: { _ in try await Task.sleep(for: .seconds(3600)) })
        await model.connect()
        XCTAssertFalse(model.connected)
        model.reconnect?.cancel()
        try await model.prepareForTermination()
        return model
    }

    private func saved(_ root: URL) throws -> CentralTerminalState.Cache {
        try JSONDecoder().decode(CentralTerminalState.Cache.self, from: Data(contentsOf: root.appendingPathComponent("conversation.json")))
    }

    func testColdStartKeepsThePersistedConversationAcrossLaunches() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("yimi-cache-" + UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let owner = CentralOwnerDataIdentity.pairing(pairing)
        // The field shape: 68 server rows through seq 884, older history on the server, and one send left in flight.
        var previous = CentralTerminalState()
        previous.bindOwner(owner)
        previous.timeline = YimiConversationTimeline(items: (0..<68).map { index in
            YimiItem(id: "item-\(index)", kind: index % 2 == 0 ? .me : .her, text: "第 \(index) 条",
                date: Date(timeIntervalSince1970: 1_792_000_000 + Double(index)), via: "text", seq: 817 + index, ownerIdentity: owner)
        } + [YimiItem(id: "me-unsent", kind: .me, text: "上次没发完", date: Date(timeIntervalSince1970: 1_792_000_100),
            delivery: .sending, via: "text", submissionEventID: "unsent")])
        previous.lastSeq = 884
        try previous.encodedCache().write(to: root.appendingPathComponent("conversation.json"))

        for run in 1...2 {
            let model = try await launch(root)
            let cache = try saved(root)
            XCTAssertEqual(cache.items.count, 69, "launch \(run) kept every cached row")
            XCTAssertEqual(cache.lastSeq, 884, "launch \(run) resumes forward sync from the cached cursor")
            XCTAssertEqual(cache.ownerIdentity, owner)
            XCTAssertEqual(cache.hasOlderHistory, true)
            XCTAssertEqual(model.timeline.count, 69, "launch \(run) shows the restored history")
            XCTAssertEqual(model.timeline.first { $0.id == "me-unsent" }?.delivery, .unconfirmed,
                "a send from an earlier run has an unknown outcome")
        }
    }

    func testAnotherPairingsCacheIsNeitherShownNorKept() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("yimi-cache-" + UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        var other = CentralTerminalState()
        other.bindOwner("another-pairing")
        other.timeline = YimiConversationTimeline(items: [YimiItem(id: "item-1", kind: .her, text: "别人的记录", date: Date(),
            via: "text", seq: 1, ownerIdentity: "another-pairing")])
        other.lastSeq = 1
        try other.encodedCache().write(to: root.appendingPathComponent("conversation.json"))

        let model = try await launch(root)
        XCTAssertTrue(model.timeline.isEmpty)
        let cache = try saved(root)
        XCTAssertTrue(cache.items.isEmpty); XCTAssertEqual(cache.lastSeq, 0)
        XCTAssertEqual(cache.ownerIdentity, CentralOwnerDataIdentity.pairing(pairing))
    }
}

/// The capability declaration fails at once, as it does offline; nothing leaves the test process.
private final class OfflineURLProtocol: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() { client?.urlProtocol(self, didFailWithError: URLError(.notConnectedToInternet)) }
    override func stopLoading() {}
}

private final class CachePairingSecrets: DesktopPairingPersisting, DesktopRecipientKeyPersisting, @unchecked Sendable {
    private let data: Data
    private let key = Curve25519.KeyAgreement.PrivateKey()
    init(data: Data) { self.data = data }
    func loadPairingData() throws -> Data? { data }
    func replacePairingData(_ data: Data) throws {}
    func removePairing() throws {}
    func loadOrCreateRecipientPrivateKey() throws -> Curve25519.KeyAgreement.PrivateKey { key }
    func removeRecipientPrivateKey() throws {}
}
