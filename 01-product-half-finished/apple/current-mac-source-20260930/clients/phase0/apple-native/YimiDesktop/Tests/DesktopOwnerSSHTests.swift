import DesktopKit
import XCTest

final class DesktopOwnerSSHTests: XCTestCase {
    @MainActor func testLocalStopRemovesAuthorizationAndPreservesIdentityAndAudit() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        for name in ["authorized_keys", "host_key", "commands.jsonl"] { try Data(name.utf8).write(to: root.appendingPathComponent(name)) }
        let ssh = DesktopOwnerSSH(directory: root, revocations: MemoryDesktopRevocations())
        try ssh.stop()
        XCTAssertFalse(FileManager.default.fileExists(atPath: root.appendingPathComponent("authorized_keys").path))
        for name in ["host_key", "commands.jsonl"] { XCTAssertEqual(try Data(contentsOf: root.appendingPathComponent(name)), Data(name.utf8)) }
        try ssh.stop()
    }

    @MainActor func testFrpcEnvironmentDropsProxyVariablesOnly() {
        let env = DesktopOwnerSSH.directEnvironment(["http_proxy": "x", "HTTPS_PROXY": "x", "all_proxy": "x", "PATH": "/bin", "NO_PROXY_HOST": "keep"])
        XCTAssertEqual(env, ["PATH": "/bin", "NO_PROXY_HOST": "keep"])
    }

    @MainActor func testRejectedCloudRevokeStillRemovesLocalAuthorization() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        try Data("test key".utf8).write(to: root.appendingPathComponent("authorized_keys"))
        let config = URLSessionConfiguration.ephemeral; config.protocolClasses = [RejectedSSHRequest.self]
        let ssh = DesktopOwnerSSH(directory: root, session: URLSession(configuration: config), revocations: MemoryDesktopRevocations())
        let id = "01900000-0000-7000-8000-000000000001"
        let governance = RealtimeWireGovernance(purposeScopes: ["personal_assistant"], consentRecordRefs: [id], policyDecisionRefs: [id], purposeTokenRefs: [id], capabilityGrantRefs: [id])
        let pairing = RealtimeDevicePairing(schema: RealtimeDevicePairing.schema, origin: "https://example.test", deviceID: id, userID: id, token: "test-token", governance: governance, media: [], pairedAt: "2026-10-19T00:00:00Z", deviceType: "mac")
        do { try await ssh.revoke(pairing); XCTFail("Cloud rejection must surface") }
        catch { XCTAssertEqual((error as NSError).code, 403) }
        XCTAssertFalse(FileManager.default.fileExists(atPath: root.appendingPathComponent("authorized_keys").path))
    }
}

private final class RejectedSSHRequest: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: 403, httpVersion: nil, headerFields: nil)!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}


extension DesktopOwnerSSHTests {
    @MainActor func testExt13FailedRevokeSurvivesRestartWithoutLocalControl() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        try Data("test key".utf8).write(to: root.appendingPathComponent("authorized_keys"))
        let store = MemoryDesktopRevocations(), config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [Ext13RevokeRequest.self]
        let session = URLSession(configuration: config)
        defer { session.invalidateAndCancel(); Ext13RevokeRequest.status = 503; Ext13RevokeRequest.requests = [] }
        let id = "01900000-0000-7000-8000-000000000001"
        let pairing = RealtimeDevicePairing(schema: RealtimeDevicePairing.schema, origin: "https://example.test", deviceID: id, userID: id, token: "test-token",
            governance: .init(purposeScopes: [], consentRecordRefs: [], policyDecisionRefs: [], purposeTokenRefs: [], capabilityGrantRefs: []),
            media: ["data"], pairedAt: "2026-10-24T00:00:00Z", deviceType: "mac")
        do { try await DesktopOwnerSSH(directory: root, session: session, revocations: store).revoke(pairing); XCTFail("Revoke must report the outage") }
        catch { XCTAssertEqual((error as NSError).code, 503) }
        XCTAssertFalse(FileManager.default.fileExists(atPath: root.appendingPathComponent("authorized_keys").path))
        XCTAssertEqual(store.intents, [.init(origin: pairing.origin, deviceID: id, token: pairing.token)])
        let restarted = DesktopOwnerSSH(directory: root, session: session, revocations: store)
        Ext13RevokeRequest.status = 200
        try await restarted.retryRevocations()
        XCTAssertTrue(store.intents.isEmpty)
        XCTAssertEqual(Ext13RevokeRequest.requests.count, 2)
        XCTAssertEqual(Ext13RevokeRequest.requests.map { $0.url?.path }, ["/v1/mac/ssh/revoke", "/v1/mac/ssh/revoke"])
        XCTAssertFalse(FileManager.default.fileExists(atPath: root.appendingPathComponent("authorized_keys").path))
    }
}

private final class MemoryDesktopRevocations: DesktopRevocationPersisting {
    var intents: [DesktopRevocation] = []
    func load() -> [DesktopRevocation] { intents }
    var didSave: (([DesktopRevocation]) -> Void)?
    func save(_ intents: [DesktopRevocation]) { self.intents = intents; didSave?(intents) }
}
private final class Ext13RevokeRequest: URLProtocol {
    static var status = 503
    static var body = "{}"
    static var holdFirst = false
    static var held: Ext13RevokeRequest?
    static var firstRequested: (() -> Void)?
    static var requests: [URLRequest] = []
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        Self.requests.append(request)
        if Self.holdFirst, Self.requests.count == 1 { Self.held = self; Self.firstRequested?(); return }
        complete()
    }
    func complete() {
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: Self.status, httpVersion: nil, headerFields: nil)!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(Self.body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}


extension DesktopOwnerSSHTests {
    @MainActor func testExt13RevokeOnlyRetiresIntentForAuthorityConfirmedRevocation() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let config = URLSessionConfiguration.ephemeral; config.protocolClasses = [Ext13RevokeRequest.self]
        let session = URLSession(configuration: config), store = MemoryDesktopRevocations()
        defer { session.invalidateAndCancel(); Ext13RevokeRequest.status = 503; Ext13RevokeRequest.body = "{}"; Ext13RevokeRequest.requests = [] }
        store.intents = [.init(origin: "https://example.test", deviceID: "old-device", token: "test-token")]
        let ssh = DesktopOwnerSSH(directory: root, session: session, revocations: store)
        Ext13RevokeRequest.status = 403
        do { try await ssh.retryRevocations(); XCTFail("A generic denial does not prove revocation") } catch { }
        XCTAssertEqual(store.intents.count, 1)
        for (status, code) in [(403, "PAIRED_DEVICE_REVOKED"), (401, "CONTROL_CAPABILITY_INVALID")] {
            store.intents = [.init(origin: "https://example.test", deviceID: "old-device", token: "test-token")]
            Ext13RevokeRequest.status = status
            Ext13RevokeRequest.body = "{\"error\":\"\(code)\"}"
            try await ssh.retryRevocations()
            XCTAssertTrue(store.intents.isEmpty, "The authority confirms revocation after a lost success response")
        }
        try await ssh.retryRevocations()
        XCTAssertEqual(Ext13RevokeRequest.requests.count, 3, "A completed intent never sends again")
    }
}


extension DesktopOwnerSSHTests {
    func testExt13RevocationKeychainPersistsAcrossStoreInstancesAndErasesAfterCompletion() throws {
        let service = "test.desktop.revocation." + UUID().uuidString
        let first = KeychainDesktopRevocations(service: service)
        defer { try? first.save([]) }
        let intents = [DesktopRevocation(origin: "https://example.test", deviceID: "old-device", token: "test-token")]
        try first.save(intents)
        XCTAssertEqual(try KeychainDesktopRevocations(service: service).load(), intents)
        try KeychainDesktopRevocations(service: service).save([])
        XCTAssertTrue(try first.load().isEmpty)
    }
}


extension DesktopOwnerSSHTests {
    @MainActor func testExt13RetryWorkerDrainsIntentAddedDuringAnotherRevoke() async throws {
        let store = MemoryDesktopRevocations(), config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [Ext13RevokeRequest.self]
        let session = URLSession(configuration: config)
        defer {
            session.invalidateAndCancel(); Ext13RevokeRequest.holdFirst = false; Ext13RevokeRequest.held = nil
            Ext13RevokeRequest.firstRequested = nil; Ext13RevokeRequest.status = 503; Ext13RevokeRequest.body = "{}"; Ext13RevokeRequest.requests = []
        }
        let first = expectation(description: "first revoke suspended"), drained = expectation(description: "both intents drained")
        Ext13RevokeRequest.status = 200; Ext13RevokeRequest.holdFirst = true
        Ext13RevokeRequest.firstRequested = { first.fulfill() }
        let id = "01900000-0000-7000-8000-000000000001"
        store.intents = [.init(origin: "https://example.test", deviceID: id, token: "test-first")]
        store.didSave = { if $0.isEmpty { drained.fulfill() } }
        let ssh = DesktopOwnerSSH(directory: FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString), session: session, revocations: store,
            sleep: { _ in throw CancellationError() })
        ssh.resumeRevocations { if $0 != nil { XCTFail("Fixture revocations succeed") } }
        await fulfillment(of: [first], timeout: 3)
        let pairing = RealtimeDevicePairing(schema: RealtimeDevicePairing.schema, origin: "https://example.test", deviceID: "01900000-0000-7000-8000-000000000002", userID: id, token: "test-second",
            governance: .init(purposeScopes: [], consentRecordRefs: [], policyDecisionRefs: [], purposeTokenRefs: [], capabilityGrantRefs: []), media: ["data"], pairedAt: "2026-10-24T00:00:00Z", deviceType: "mac")
        try ssh.rememberRevocation(pairing)
        ssh.resumeRevocations { if $0 != nil { XCTFail("Fixture revocations succeed") } }
        Ext13RevokeRequest.held?.complete()
        await fulfillment(of: [drained], timeout: 3)
        XCTAssertTrue(store.intents.isEmpty)
        XCTAssertEqual(Ext13RevokeRequest.requests.map { $0.value(forHTTPHeaderField: "Authorization") }, ["Bearer test-first", "Bearer test-second"])
    }
}

extension DesktopOwnerSSHTests {
    /// 11-06: a Wi-Fi switch dropped one provision call and the owner saw a stale English error all evening.
    /// A short drop must stay silent; a long one is shown in Chinese and cleared once provisioning succeeds.
    @MainActor func testShortDropStaysSilentAndRecoveryClearsShownOutage() async throws {
        let explained = UserDefaults.standard.object(forKey: "desktop.ownerSSHExplained")
        UserDefaults.standard.set(true, forKey: "desktop.ownerSSHExplained")
        defer { UserDefaults.standard.set(explained, forKey: "desktop.ownerSSHExplained") }
        let outage = "电脑操作暂时连不上，依米正在自动重连。"
        for (drops, expected) in [(1, [String?]([nil])), (DesktopOwnerSSH.visibleOutageFailures, [outage, nil])] {
            let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
            try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
            defer { try? FileManager.default.removeItem(at: root) }
            let config = URLSessionConfiguration.ephemeral; config.protocolClasses = [DroppedProvisionRequest.self]
            let session = URLSession(configuration: config)
            DroppedProvisionRequest.drops = drops; DroppedProvisionRequest.calls = 0
            defer { session.invalidateAndCancel() }
            // The first steady 30 s wait ends the loop, after the success report.
            let ssh = DesktopOwnerSSH(directory: root, session: session, revocations: MemoryDesktopRevocations(),
                                      sleep: { if $0 == .seconds(30) { throw CancellationError() } })
            var reports: [String?] = []
            let settled = expectation(description: "provision succeeded after \(drops) drops")
            ssh.update(pairing: DroppedProvisionRequest.pairing, paused: false) { message in
                reports.append(message)
                if message == nil { settled.fulfill() }
            }
            await fulfillment(of: [settled], timeout: 10)
            XCTAssertEqual(reports, expected)
            XCTAssertEqual(DroppedProvisionRequest.calls, drops + 1)
            XCTAssertFalse(reports.compactMap { $0 }.contains { $0.contains("network") || $0.contains("Mac 账户") })
        }
    }
}

private final class DroppedProvisionRequest: URLProtocol {
    static var drops = 0
    static var calls = 0
    static let pairing = RealtimeDevicePairing(schema: RealtimeDevicePairing.schema, origin: "https://example.test",
        deviceID: "01900000-0000-7000-8000-000000000001", userID: "01900000-0000-7000-8000-000000000001", token: "test-token",
        governance: .init(purposeScopes: [], consentRecordRefs: [], policyDecisionRefs: [], purposeTokenRefs: [], capabilityGrantRefs: []),
        media: ["data"], pairedAt: "2026-11-06T00:00:00Z", deviceType: "mac")
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        Self.calls += 1
        guard Self.calls > Self.drops else { client?.urlProtocol(self, didFailWithError: URLError(.networkConnectionLost)); return }
        // Paused provisioning keeps the test from launching sshd or frpc.
        let body = #"{"schema":"paios.owner-mac-ssh.v1","device_id":"01900000-0000-7000-8000-000000000001","authorized_key":"ssh-ed25519 AAAAtest","paused":true,"relay":{"server_addr":"relay.test","token":"t","proxy_name":"p","secret_key":"s","server_port":7000}}"#
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

extension DesktopOwnerSSHTests {
    @MainActor func testTransientHTTPStatusesRetryAndChildExitOrConfigRotationSelfHeals() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let trashDir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: trashDir, withIntermediateDirectories: true)
        defer {
            try? FileManager.default.trashItem(at: root, resultingItemURL: nil)
            try? FileManager.default.trashItem(at: trashDir, resultingItemURL: nil)
        }
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [ScriptedSSHProvisionProtocol.self]
        let session = URLSession(configuration: config)
        defer { session.invalidateAndCancel(); ScriptedSSHProvisionProtocol.handler = nil }

        final class HarnessState: @unchecked Sendable {
            let lock = NSLock()
            var step = 0
            var spawned: [Process] = []
            var pausedCalled = false
        }
        let state = HarnessState()
        let steady = expectation(description: "self-healed after HTTP 500/429/408, crash, and key/relay rotation")

        ScriptedSSHProvisionProtocol.handler = { request in
            if request.url?.path == "/v1/mac/ssh/pause" {
                state.lock.withLock { state.pausedCalled = true }
                return (200, "{}")
            }
            let current = state.lock.withLock { state.step += 1; return state.step }
            switch current {
            case 1: return (500, "{}")
            case 2: return (429, "{}")
            case 3: return (408, "{}")
            case 4:
                return (200, ScriptedSSHProvisionProtocol.provisionJSON(key: "ssh-ed25519 AAAAkey1", token: "token1"))
            case 5:
                return (200, ScriptedSSHProvisionProtocol.provisionJSON(key: "ssh-ed25519 AAAAkey1", token: "token1"))
            default:
                return (200, ScriptedSSHProvisionProtocol.provisionJSON(key: "ssh-ed25519 AAAAkey2", token: "token2"))
            }
        }

        let ssh = DesktopOwnerSSH(
            directory: root,
            session: session,
            revocations: MemoryDesktopRevocations(),
            sleep: { delay in
                let current = state.lock.withLock { state.step }
                if delay == .seconds(30) {
                    if current == 4 {
                        let victim = state.lock.withLock { state.spawned.first }
                        if let victim, victim.isRunning {
                            kill(victim.processIdentifier, SIGKILL)
                            while victim.isRunning { try await Task.sleep(for: .milliseconds(5)) }
                        }
                        return
                    }
                    if current == 5 { return }
                    if current >= 6 {
                        steady.fulfill()
                        throw CancellationError()
                    }
                }
            },
            trash: { url in
                try FileManager.default.moveItem(at: url, to: trashDir.appendingPathComponent(UUID().uuidString + "-" + url.lastPathComponent))
            },
            superviseProcess: { _, _, _, pipe in
                let process = Process()
                process.executableURL = URL(fileURLWithPath: "/bin/cat")
                process.standardInput = pipe
                process.standardOutput = FileHandle.nullDevice
                process.standardError = FileHandle.nullDevice
                try process.run()
                state.lock.withLock { state.spawned.append(process) }
                return process
            }
        )

        var reports: [String?] = []
        ssh.update(pairing: DroppedProvisionRequest.pairing, paused: false) { reports.append($0) }
        await fulfillment(of: [steady], timeout: 15)

        XCTAssertEqual(state.lock.withLock { state.spawned.count }, 6)
        XCTAssertEqual(try String(contentsOf: root.appendingPathComponent("authorized_keys"), encoding: .utf8), "ssh-ed25519 AAAAkey2\n")
        XCTAssertTrue(try String(contentsOf: root.appendingPathComponent("frpc.json"), encoding: .utf8).contains("token2"))
        XCTAssertFalse(reports.compactMap { $0 }.contains { $0.contains("电脑操作不可用") })

        if let active = state.lock.withLock({ state.spawned.last }), active.isRunning {
            kill(active.processIdentifier, SIGKILL)
            while active.isRunning { try await Task.sleep(for: .milliseconds(5)) }
        }
        let paused = expectation(description: "pause request sent after crashed child")
        ScriptedSSHProvisionProtocol.handler = { request in
            if request.url?.path == "/v1/mac/ssh/pause" {
                state.lock.withLock { state.pausedCalled = true }
                paused.fulfill()
            }
            return (200, "{}")
        }
        ssh.update(pairing: DroppedProvisionRequest.pairing, paused: true) { _ in }
        await fulfillment(of: [paused], timeout: 5)
        XCTAssertTrue(state.lock.withLock { state.pausedCalled })

        try Data("audit".utf8).write(to: ssh.auditURL)
        try await ssh.acceptTrustedHistoryEpoch("epoch-2")
        XCTAssertFalse(FileManager.default.fileExists(atPath: ssh.auditURL.path))
        XCTAssertTrue((try FileManager.default.contentsOfDirectory(atPath: trashDir.path)).contains { $0.hasSuffix("commands.jsonl") })
        ssh.shutdown()
    }

    @MainActor func testRemotelyPausedLeaseStopsProcessesAndResumesOnSubsequentUnpausedPoll() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.trashItem(at: root, resultingItemURL: nil) }

        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [ScriptedSSHProvisionProtocol.self]
        let session = URLSession(configuration: config)
        defer { session.invalidateAndCancel(); ScriptedSSHProvisionProtocol.handler = nil }

        final class PauseResumeState: @unchecked Sendable {
            let lock = NSLock()
            var poll = 0
            var spawned: [Process] = []
            var pausedAuthExisted = true
            var pausedRunningCount = -1
        }
        let state = PauseResumeState()
        let resumed = expectation(description: "remotely paused lease resumed on third poll")

        ScriptedSSHProvisionProtocol.handler = { _ in
            let current = state.lock.withLock { state.poll += 1; return state.poll }
            switch current {
            case 1:
                return (200, ScriptedSSHProvisionProtocol.provisionJSON(key: "ssh-ed25519 AAAAbeforePause", token: "tok1", paused: false))
            case 2:
                return (200, ScriptedSSHProvisionProtocol.provisionJSON(key: "ssh-ed25519 AAAAbeforePause", token: "tok1", paused: true))
            default:
                return (200, ScriptedSSHProvisionProtocol.provisionJSON(key: "ssh-ed25519 AAAAafterResume", token: "tok2", paused: false))
            }
        }

        let ssh = DesktopOwnerSSH(
            directory: root,
            session: session,
            revocations: MemoryDesktopRevocations(),
            sleep: { delay in
                guard delay == .seconds(30) else { return }
                let current = state.lock.withLock { state.poll }
                if current == 2 {
                    let authExists = FileManager.default.fileExists(atPath: root.appendingPathComponent("authorized_keys").path)
                    let snap = state.lock.withLock { state.spawned }
                    for proc in snap {
                        for _ in 0..<100 where proc.isRunning { try await Task.sleep(for: .milliseconds(5)) }
                    }
                    state.lock.withLock {
                        state.pausedAuthExisted = authExists
                        state.pausedRunningCount = snap.filter(\.isRunning).count
                    }
                } else if current >= 3 {
                    resumed.fulfill()
                    throw CancellationError()
                }
            },
            superviseProcess: { _, _, _, pipe in
                let process = Process()
                process.executableURL = URL(fileURLWithPath: "/bin/cat")
                process.standardInput = pipe
                process.standardOutput = FileHandle.nullDevice
                process.standardError = FileHandle.nullDevice
                try process.run()
                state.lock.withLock { state.spawned.append(process) }
                return process
            }
        )

        ssh.update(pairing: DroppedProvisionRequest.pairing, paused: false) { _ in }
        await fulfillment(of: [resumed], timeout: 10)

        XCTAssertFalse(state.lock.withLock { state.pausedAuthExisted }, "Remote pause must remove authorized_keys")
        XCTAssertEqual(state.lock.withLock { state.pausedRunningCount }, 0, "Remote pause must stop active children")
        XCTAssertEqual(state.lock.withLock { state.spawned.count }, 4, "Subsequent unpaused poll on same lease must relaunch sshd and frpc")
        XCTAssertEqual(try String(contentsOf: root.appendingPathComponent("authorized_keys"), encoding: .utf8),
                       "ssh-ed25519 AAAAafterResume\n")
        ssh.shutdown()
    }

    @MainActor func testStopDuringStartupNeverRecreatesAuthorizedKeysOrBlocksMainThreadOnEmbeddedLock() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let fakeBundle = root.appendingPathComponent("FakeHost.app", isDirectory: true)
        let helperBinDir = fakeBundle.appendingPathComponent("Contents/Helpers/CuaDriver.app/Contents/MacOS", isDirectory: true)
        let runtimeDir = fakeBundle.appendingPathComponent("Contents/Resources/opengcua", isDirectory: true)
        let sshDir = root.appendingPathComponent("ssh", isDirectory: true)
        try FileManager.default.createDirectory(at: helperBinDir, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: runtimeDir, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: sshDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.trashItem(at: root, resultingItemURL: nil) }

        // Fake cua-driver sleeps without creating socket `s`, holding EmbeddedCUA.lock for up to 3s during acquire().
        let fakeDriver = helperBinDir.appendingPathComponent("cua-driver")
        try Data("#!/bin/sh\nsleep 5\n".utf8).write(to: fakeDriver)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: fakeDriver.path)

        let embedded = EmbeddedCUA(directory: sshDir, bundle: fakeBundle)
        let previousEmbeddedPref = UserDefaults.standard.object(forKey: "desktop.embeddedCUAEnabled")
        UserDefaults.standard.set(true, forKey: "desktop.embeddedCUAEnabled")
        defer {
            if let previousEmbeddedPref { UserDefaults.standard.set(previousEmbeddedPref, forKey: "desktop.embeddedCUAEnabled") }
            else { UserDefaults.standard.removeObject(forKey: "desktop.embeddedCUAEnabled") }
            try? embedded.release(owner: "sky")
        }

        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [ScriptedSSHProvisionProtocol.self]
        let session = URLSession(configuration: config)
        defer { session.invalidateAndCancel(); ScriptedSSHProvisionProtocol.handler = nil }

        let provisionServed = expectation(description: "provision served while EmbeddedCUA lock is held")
        final class StartupState: @unchecked Sendable {
            let lock = NSLock()
            var servedOnce = false
            var spawned: [Process] = []
        }
        let state = StartupState()
        ScriptedSSHProvisionProtocol.handler = { _ in
            let first = state.lock.withLock {
                guard !state.servedOnce else { return false }
                state.servedOnce = true
                return true
            }
            if first { provisionServed.fulfill() }
            return (200, ScriptedSSHProvisionProtocol.provisionJSON(key: "ssh-ed25519 AAAAstaleStartup", token: "tok", paused: false))
        }

        // Sky acquires EmbeddedCUA on a background thread, holding EmbeddedCUA.lock for 3 seconds.
        let lockEntered = AsyncStream<Void>.makeStream()
        let lockFinished = AsyncStream<Void>.makeStream()
        DispatchQueue.global().async {
            lockEntered.continuation.yield(())
            _ = try? embedded.acquire(owner: "sky")
            lockFinished.continuation.yield(())
        }
        var enteredIter = lockEntered.stream.makeAsyncIterator()
        _ = await enteredIter.next()
        try await Task.sleep(for: .milliseconds(80))

        let ssh = DesktopOwnerSSH(
            directory: sshDir,
            embedded: embedded,
            session: session,
            revocations: MemoryDesktopRevocations(),
            sleep: { _ in try await Task.sleep(for: .seconds(60)) },
            superviseProcess: { _, _, _, pipe in
                let process = Process()
                process.executableURL = URL(fileURLWithPath: "/bin/cat")
                process.standardInput = pipe
                try process.run()
                state.lock.withLock { state.spawned.append(process) }
                return process
            }
        )

        ssh.update(pairing: DroppedProvisionRequest.pairing, paused: false) { _ in }
        await fulfillment(of: [provisionServed], timeout: 5)
        // Give ProcessSupervisor.ensureRunning time to hit embedded.failed / embedded.start() waiting on EmbeddedCUA.lock.
        try await Task.sleep(for: .milliseconds(100))

        // P1-4: Main-actor stop() must NOT block waiting on EmbeddedCUA.lock (3s)!
        let startStop = ContinuousClock.now
        try ssh.stop()
        let stopElapsed = startStop.duration(to: .now)
        XCTAssertLessThan(stopElapsed, .milliseconds(500), "MainActor stop() must never block on EmbeddedCUA's startup lock")

        // P0-5: Wait for blocked EmbeddedCUA startup to unwind, and verify stale startup NEVER wrote authorized_keys or spawned children.
        var finishedIter = lockFinished.stream.makeAsyncIterator()
        _ = await finishedIter.next()
        try await Task.sleep(for: .milliseconds(150))
        XCTAssertFalse(FileManager.default.fileExists(atPath: sshDir.appendingPathComponent("authorized_keys").path),
                       "Stale startup after stopImmediate() must never recreate authorized_keys")
        XCTAssertTrue(state.lock.withLock { state.spawned.isEmpty },
                      "Stale startup after stopImmediate() must never spawn sshd or frpc")
        ssh.shutdown()
    }
}

private final class ScriptedSSHProvisionProtocol: URLProtocol {
    static var handler: ((URLRequest) -> (Int, String))?
    static func provisionJSON(key: String, token: String, paused: Bool = false) -> String {
        #"{"schema":"paios.owner-mac-ssh.v1","device_id":"01900000-0000-7000-8000-000000000001","authorized_key":"\#(key)","paused":\#(paused),"relay":{"server_addr":"relay.test","token":"\#(token)","proxy_name":"p","secret_key":"s","server_port":7000}}"#
    }
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let (status, body) = Self.handler?(request) ?? (500, "{}")
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}
