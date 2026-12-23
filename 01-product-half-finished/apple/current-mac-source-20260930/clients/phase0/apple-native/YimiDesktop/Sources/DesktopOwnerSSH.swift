import Darwin
import DesktopKit
import Foundation
import Security

/// Owns only the paired account's OpenSSH processes; Desktop owns pause state.
@MainActor final class DesktopOwnerSSH {
    struct Provision: Decodable, Equatable, Sendable {
        let schema: String, device_id: String, authorized_key: String
        let paused: Bool
        let relay: Relay
        struct Relay: Decodable, Equatable, Sendable {
            let server_addr: String, token: String, proxy_name: String, secret_key: String
            let server_port: Int
        }
    }

    private struct ActiveConfig: Equatable, Sendable {
        let authorizedKey: String
        let relay: Provision.Relay
        let embeddedEnabled: Bool
    }

    private final class ProcessSupervisor: @unchecked Sendable {
        let directory: URL, auditURL: URL
        private let embedded: EmbeddedCUA
        private let customSupervise: (@Sendable (String, [String], [String: String]?, Pipe) throws -> Process)?
        private let queue = DispatchQueue(label: "ai.paios.desktop.owner-ssh")
        private let lock = NSLock()
        private var generation: UInt64 = 0
        private var children: [Process] = [], lifelines: [Pipe] = []
        private var activeConfig: ActiveConfig?

        init(directory: URL, embedded: EmbeddedCUA,
             customSupervise: (@Sendable (String, [String], [String: String]?, Pipe) throws -> Process)?) {
            self.directory = directory; self.auditURL = directory.appendingPathComponent("commands.jsonl")
            self.embedded = embedded; self.customSupervise = customSupervise
        }

        func nextLeaseGeneration() -> UInt64 { lock.withLock { generation &+= 1; return generation } }

        private func removeAuthorizedKeys() throws {
            let auth = directory.appendingPathComponent("authorized_keys")
            if FileManager.default.fileExists(atPath: auth.path) { try FileManager.default.removeItem(at: auth) }
        }

        private func detachLocked(advanceGeneration: Bool, removeAuth: Bool) throws -> ([Pipe], [Process]) {
            if advanceGeneration { generation &+= 1 }
            activeConfig = nil
            defer { lifelines = []; children = [] }
            if removeAuth { try removeAuthorizedKeys() }
            return (lifelines, children)
        }

        private func closePipes(_ pipes: [Pipe]) { for pipe in pipes { try? pipe.fileHandleForWriting.close() } }

        private static func waitForExit(_ process: Process) {
            // Avoids Foundation Process.waitUntilExit() spinning CFRunLoopRun on recycled GCD worker threads.
            while process.isRunning { Thread.sleep(forTimeInterval: 0.005) }
        }

        private func reap(_ exiting: [Process], stopEmbedded: Bool = true) {
            for child in exiting {
                Self.waitForExit(child)
                if child.terminationStatus != 0 { NSLog("OwnerSSH supervised child exited with status %d", child.terminationStatus) }
            }
            guard stopEmbedded else { return }
            do { try embedded.stop() } catch { NSLog("OwnerSSH embedded stop failed: %@", error.localizedDescription) }
        }

        private func runOnQueue<T: Sendable>(_ work: @escaping @Sendable () throws -> T) async throws -> T {
            try await withCheckedThrowingContinuation { continuation in
                queue.async {
                    do { continuation.resume(returning: try work()) } catch { continuation.resume(throwing: error) }
                }
            }
        }

        func stopImmediate() throws {
            let (pipes, exiting) = try lock.withLock { try detachLocked(advanceGeneration: true, removeAuth: true) }
            closePipes(pipes)
            queue.async { [self] in reap(exiting) }
        }

        func stopAndWait() async throws {
            try stopImmediate()
            await withCheckedContinuation { continuation in queue.async { continuation.resume() } }
        }

        func pauseProcesses(leaseGeneration: UInt64) async throws {
            try await runOnQueue { [self] in
                let (pipes, exiting) = try lock.withLock {
                    guard generation == leaseGeneration else { throw CancellationError() }
                    return try detachLocked(advanceGeneration: false, removeAuth: true)
                }
                closePipes(pipes); reap(exiting)
            }
        }

        func prepareIdentity(deviceID: String, leaseGeneration: UInt64) async throws -> (hostPublicKey: String, scopeIdentity: String) {
            try await runOnQueue { [self] in
                guard lock.withLock({ generation == leaseGeneration }) else { throw CancellationError() }
                try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
                let key = directory.appendingPathComponent("host_key")
                if !FileManager.default.fileExists(atPath: key.path) {
                    let process = Process()
                    process.executableURL = URL(fileURLWithPath: "/usr/bin/ssh-keygen")
                    process.arguments = ["-q", "-t", "ed25519", "-N", "", "-f", key.path]
                    process.standardOutput = FileHandle.nullDevice; process.standardError = FileHandle.standardError
                    try process.run(); Self.waitForExit(process)
                    guard process.terminationStatus == 0 else { throw CocoaError(.executableRuntimeMismatch) }
                }
                let host = try String(contentsOf: key.appendingPathExtension("pub"), encoding: .utf8)
                    .split(whereSeparator: \.isWhitespace).prefix(2).joined(separator: " ")
                let scopeFile = directory.appendingPathComponent("exec-scope-" + deviceID)
                if !FileManager.default.fileExists(atPath: scopeFile.path) {
                    let value = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
                    try Data(value.utf8).write(to: scopeFile, options: .atomic)
                    try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: scopeFile.path)
                }
                let scopeIdentity = try String(contentsOf: scopeFile, encoding: .utf8)
                guard scopeIdentity.range(of: "^[0-9a-f]{32}$", options: .regularExpression) != nil else { throw CocoaError(.fileReadCorruptFile) }
                return (host, scopeIdentity)
            }
        }

        func ensureRunning(_ config: Provision, scopeIdentity: String, embeddedEnabled: Bool, leaseGeneration: UInt64) async throws {
            try await runOnQueue { [self] in
                let desired = ActiveConfig(authorizedKey: config.authorized_key, relay: config.relay, embeddedEnabled: embeddedEnabled)
                let embeddedFailed = embeddedEnabled && embedded.failed
                let teardown: ([Pipe], [Process], Bool)? = try lock.withLock {
                    guard generation == leaseGeneration else { throw CancellationError() }
                    if activeConfig == desired, !children.isEmpty, children.allSatisfy(\.isRunning), !embeddedFailed { return nil }
                    let (pipes, exiting) = try detachLocked(advanceGeneration: false, removeAuth: false)
                    return (pipes, exiting, !pipes.isEmpty || !exiting.isEmpty || embeddedFailed || !embeddedEnabled)
                }
                guard let (pipes, exiting, needsStop) = teardown else { return }
                if needsStop { closePipes(pipes); reap(exiting) }
                guard lock.withLock({ generation == leaseGeneration }) else { throw CancellationError() }
                try startProcesses(config, desired: desired, scopeIdentity: scopeIdentity,
                                   embeddedEnabled: embeddedEnabled, leaseGeneration: leaseGeneration)
            }
        }

        private func startProcesses(_ config: Provision, desired: ActiveConfig, scopeIdentity: String,
                                    embeddedEnabled: Bool, leaseGeneration: UInt64) throws {
            if embeddedEnabled { try embedded.start() }
            guard lock.withLock({ generation == leaseGeneration }) else {
                if embeddedEnabled { try? embedded.stop() }
                throw CancellationError()
            }
            var socketFD = socket(AF_INET, SOCK_STREAM, 0)
            defer { if socketFD >= 0 { close(socketFD) } }
            var address = sockaddr_in()
            address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
            address.sin_family = sa_family_t(AF_INET); address.sin_addr.s_addr = inet_addr("127.0.0.1")
            var length = socklen_t(MemoryLayout<sockaddr_in>.size)
            let port = try withUnsafeMutablePointer(to: &address) { pointer in
                try pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { raw -> UInt16 in
                    guard bind(socketFD, raw, length) == 0, getsockname(socketFD, raw, &length) == 0 else { throw POSIXError(.EADDRINUSE) }
                    return UInt16(bigEndian: pointer.pointee.sin_port)
                }
            }
            func write(_ name: String, _ value: String) throws {
                let target = directory.appendingPathComponent(name)
                try Data(value.utf8).write(to: target, options: .atomic)
                try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: target.path)
            }
            let resources = Bundle.main.resourceURL ?? directory
            let helper = resources.appendingPathComponent("owner-ssh-audit").path
            func quoted(_ value: String) -> String {
                "\"" + value.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"") + "\""
            }
            try write("sshd_config", [
                "Port \(port)", "ListenAddress 127.0.0.1",
                "HostKey \(quoted(directory.appendingPathComponent("host_key").path))",
                "AuthorizedKeysFile \(quoted(directory.appendingPathComponent("authorized_keys").path))",
                "PidFile none", "PasswordAuthentication no", "KbdInteractiveAuthentication no",
                "UsePAM no", "StrictModes yes", "AllowUsers \(NSUserName())",
                "AllowTcpForwarding local", "PermitOpen 127.0.0.1:\(AndroidVirtualDevice.adbPort)", "GatewayPorts no", "AllowStreamLocalForwarding no", "PermitTTY no",
                "ForceCommand '\(helper.replacingOccurrences(of: "'", with: "'\"'\"'"))' '\(auditURL.path.replacingOccurrences(of: "'", with: "'\"'\"'"))' '\(scopeIdentity)'"
            ].joined(separator: "\n") + "\n")
            let relay = config.relay
            let frp: [String: Any] = [
                "loginFailExit": false, "serverAddr": relay.server_addr, "serverPort": relay.server_port,
                "auth": ["method": "token", "token": relay.token], "transport": ["protocol": "wss", "tls": ["trustedCaFile": "/etc/ssl/cert.pem"]],
                "proxies": [["name": relay.proxy_name, "type": "stcp", "secretKey": relay.secret_key, "localIP": "127.0.0.1", "localPort": port]]
            ]
            try write("frpc.json", String(decoding: JSONSerialization.data(withJSONObject: frp), as: UTF8.self))
            close(socketFD); socketFD = -1
            try lock.withLock {
                guard generation == leaseGeneration else { throw CancellationError() }
                try write("authorized_keys", config.authorized_key + "\n")
            }
            var launched: [(Process, Pipe)] = []
            do {
                for spec: (String, [String], [String: String]?) in [
                    ("/usr/sbin/sshd", ["-D", "-e", "-f", directory.appendingPathComponent("sshd_config").path], nil),
                    (resources.appendingPathComponent("frpc").path, ["-c", directory.appendingPathComponent("frpc.json").path], DesktopOwnerSSH.directEnvironment())
                ] {
                    guard lock.withLock({ generation == leaseGeneration }) else { throw CancellationError() }
                    launched.append(try supervise(spec.0, spec.1, environment: spec.2))
                }
                let accepted = lock.withLock { () -> Bool in
                    guard generation == leaseGeneration else { return false }
                    children = launched.map(\.0); lifelines = launched.map(\.1); activeConfig = desired
                    return true
                }
                guard accepted else { throw CancellationError() }
            } catch {
                closePipes(launched.map(\.1)); reap(launched.map(\.0), stopEmbedded: embeddedEnabled)
                lock.withLock { if generation == leaseGeneration { try? removeAuthorizedKeys() } }
                throw error
            }
        }

        private func supervise(_ path: String, _ arguments: [String], environment: [String: String]?) throws -> (Process, Pipe) {
            let pipe = Pipe()
            guard fcntl(pipe.fileHandleForWriting.fileDescriptor, F_SETFD, FD_CLOEXEC) != -1 else {
                throw POSIXError(POSIXErrorCode(rawValue: errno)!)
            }
            defer { pipe.fileHandleForReading.closeFile() }
            if let customSupervise { return (try customSupervise(path, arguments, environment, pipe), pipe) }
            let process = Process()
            process.executableURL = Bundle.main.resourceURL!.appendingPathComponent("owner-ssh-audit")
            process.arguments = ["--supervise", path] + arguments
            process.environment = environment; process.standardInput = pipe
            process.standardOutput = FileHandle.nullDevice; process.standardError = FileHandle.standardError
            try process.run()
            return (process, pipe)
        }
    }

    let directory: URL
    /// Six failed calls span about half a minute of backoff (0.5+1+2+4+8 s minimum before the sixth).
    static let visibleOutageFailures = 6
    var auditURL: URL { directory.appendingPathComponent("commands.jsonl") }

    func acceptTrustedHistoryEpoch(_ epoch: String) async throws {
        let marker = directory.appendingPathComponent("history-epoch")
        if (try? String(contentsOf: marker, encoding: .utf8)) == epoch { return }
        let previous = lease
        lease?.cancel(); lease = nil
        await previous?.value
        try await supervisor.stopAndWait()
        for path in [auditURL, directory.appendingPathComponent("opengcua-output")] {
            if FileManager.default.fileExists(atPath: path.path) { try trash(path) }
        }
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        try Data(epoch.utf8).write(to: marker, options: .atomic)
    }

    private var lease: Task<Void, Never>?
    private let supervisor: ProcessSupervisor
    private let session: URLSession
    private let revocations: any DesktopRevocationPersisting
    private var revocationRetry: Task<Void, Never>?
    private let sleep: @Sendable (Duration) async throws -> Void
    private let trash: @Sendable (URL) throws -> Void

    init(directory: URL, embedded: EmbeddedCUA? = nil, session: URLSession = ProductionRealtimePublicControlProvider.makeSession(),
         revocations: any DesktopRevocationPersisting = KeychainDesktopRevocations(),
         sleep: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) },
         trash: @escaping @Sendable (URL) throws -> Void = { try FileManager.default.trashItem(at: $0, resultingItemURL: nil) },
         superviseProcess: (@Sendable (String, [String], [String: String]?, Pipe) throws -> Process)? = nil) {
        self.directory = directory; self.session = session; self.revocations = revocations; self.sleep = sleep; self.trash = trash
        let resolvedEmbedded = embedded ?? EmbeddedCUA(directory: directory)
        self.supervisor = ProcessSupervisor(directory: directory, embedded: resolvedEmbedded, customSupervise: superviseProcess)
    }

    /// Reports nil once provisioning succeeds, so the owner's screen drops a message that no longer holds.
    func update(pairing: RealtimeDevicePairing?, paused: Bool, report: @escaping (String?) -> Void) {
        lease?.cancel(); lease = nil
        do { try stop() } catch { report(DesktopUserFacingError.message(error)) }
        guard let pairing else { return }
        do { if try hasPendingRevocation(pairing) { return } }
        catch { report(DesktopUserFacingError.message(error)); return }
        let leaseGeneration = supervisor.nextLeaseGeneration()
        let supervisor = self.supervisor
        lease = Task {
            do {
                if paused { _ = try await request(pairing, action: "pause", body: [:]); return }
                let identity = try await supervisor.prepareIdentity(deviceID: pairing.deviceID, leaseGeneration: leaseGeneration)
                try Task.checkCancellation()
                // A network switch drops a call or two; retry on the shared backoff and show only an outage that
                // outlasts about half a minute of retries (the owner reads a passing blip as a bug).
                var failures = 0
                while !Task.isCancelled {
                    do {
                        let data = try await request(pairing, action: "provision", body: [
                            "ssh_user": NSUserName(),
                            "home": FileManager.default.homeDirectoryForCurrentUser.path,
                            "host_public_key": identity.hostPublicKey,
                            "exec_scope_identity": identity.scopeIdentity
                        ])
                        try Task.checkCancellation()
                        let provision = try JSONDecoder().decode(Provision.self, from: data)
                        guard provision.schema == "paios.owner-mac-ssh.v1", provision.device_id == pairing.deviceID,
                              provision.authorized_key.hasPrefix("ssh-ed25519 "), !provision.authorized_key.contains("\n") else {
                            throw CocoaError(.fileReadCorruptFile)
                        }
                        if provision.paused {
                            try await supervisor.pauseProcesses(leaseGeneration: leaseGeneration)
                        } else {
                            let embeddedEnabled = UserDefaults.standard.bool(forKey: "desktop.embeddedCUAEnabled")
                            try await supervisor.ensureRunning(provision, scopeIdentity: identity.scopeIdentity,
                                                               embeddedEnabled: embeddedEnabled, leaseGeneration: leaseGeneration)
                        }
                        failures = 0; report(nil)
                    } catch let error as URLError where error.code != .cancelled {
                        failures += 1
                    } catch let error as NSError where error.domain == "OwnerMacSSH" && (error.code == 408 || error.code == 429 || (500...599).contains(error.code)) {
                        failures += 1
                    } catch let error as CocoaError where error.code == .executableRuntimeMismatch {
                        failures += 1
                    } catch is POSIXError {
                        failures += 1
                    }
                    if failures >= Self.visibleOutageFailures { report("电脑操作暂时连不上，依米正在自动重连。") }
                    try await self.sleep(failures == 0 ? .seconds(30) : AssistantReconnectBackoff.delay(attempt: failures - 1))
                }
            } catch is CancellationError {} catch let error as URLError where error.code == .cancelled {} catch {
                guard !Task.isCancelled else { return }
                do { try stop() } catch { report(DesktopUserFacingError.message(error)) }
                report("电脑操作不可用：" + DesktopUserFacingError.message(error))
            }
        }
    }

    func revoke(_ pairing: RealtimeDevicePairing) async throws {
        lease?.cancel(); lease = nil; try stop()
        try rememberRevocation(pairing)
        try await retryRevocations()
    }
    func rememberRevocation(_ pairing: RealtimeDevicePairing) throws {
        let intent = DesktopRevocation(origin: pairing.origin, deviceID: pairing.deviceID, token: pairing.token)
        var pending = try revocations.load()
        if !pending.contains(intent) { pending.append(intent); try revocations.save(pending) }
    }
    func hasPendingRevocation(_ pairing: RealtimeDevicePairing) throws -> Bool {
        try revocations.load().contains { $0.deviceID == pairing.deviceID && $0.token == pairing.token }
    }
    func hasPendingRevocations() throws -> Bool { try !revocations.load().isEmpty }
    func retryRevocations() async throws {
        for intent in try revocations.load() {
            _ = try await request(origin: intent.origin, deviceID: intent.deviceID, token: intent.token, action: "revoke", body: [:])
            var remaining = try revocations.load(); remaining.removeAll { $0 == intent }; try revocations.save(remaining)
        }
    }
    func resumeRevocations(report: @escaping (String?) -> Void) {
        guard revocationRetry == nil else { return }
        revocationRetry = Task { [weak self, sleep] in
            var attempt = 0
            defer { self?.revocationRetry = nil }
            while !Task.isCancelled {
                do {
                    guard let self else { return }
                    try await retryRevocations()
                    if try revocations.load().isEmpty { report(nil); return }
                    continue
                }
                catch { report("这台电脑已停止连接；云端解绑待重试：" + DesktopUserFacingError.message(error)) }
                do { try await sleep(AssistantReconnectBackoff.delay(attempt: attempt)); attempt += 1 }
                catch { return }
            }
        }
    }
    func stop() throws {
        try supervisor.stopImmediate()
    }
    func shutdown() { lease?.cancel(); lease = nil; do { try stop() } catch { NSLog("SSH shutdown failed: %@", error.localizedDescription) } }
    private func request(_ pairing: RealtimeDevicePairing, action: String, body: [String: String]) async throws -> Data {
        try await request(origin: pairing.origin, deviceID: pairing.deviceID, token: pairing.token, action: action, body: body)
    }
    private func request(origin: String, deviceID: String, token: String, action: String, body: [String: String]) async throws -> Data {
        var request = URLRequest(url: URL(string: origin + "/v1/mac/ssh/" + action)!)
        request.httpMethod = "POST"; request.timeoutInterval = 20
        request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: body.merging(["device_id": deviceID]) { _, id in id })
        let (data, response) = try await session.data(for: request, delegate: RealtimeNoRedirectDelegate())
        guard let response = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
        if action == "revoke", let code = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["error"] as? String,
           RealtimePublicControlAdapterError.unexpectedHTTPStatus(response.statusCode, code).isPairingRevoked { return data }
        guard response.statusCode == 200 else { throw NSError(domain: "OwnerMacSSH", code: response.statusCode, userInfo: [NSLocalizedDescriptionKey: "账户连接请求失败（HTTP \(response.statusCode)）"]) }
        return data
    }
    // frpc reaches the relay in Beijing; the system proxy it would inherit detours the tunnel abroad.
    nonisolated static func directEnvironment(_ environment: [String: String] = ProcessInfo.processInfo.environment) -> [String: String] {
        environment.filter { !$0.key.lowercased().hasSuffix("_proxy") }
    }
}


struct DesktopRevocation: Codable, Equatable {
    let origin: String
    let deviceID: String
    let token: String
}
protocol DesktopRevocationPersisting {
    func load() throws -> [DesktopRevocation]
    func save(_ intents: [DesktopRevocation]) throws
}
/// Separate from active pairing: these credentials can only enter the revoke request path.
final class KeychainDesktopRevocations: DesktopRevocationPersisting {
    private let service: String
    init(service: String = KeychainRealtimeDevicePairingStore.service) { self.service = service }
    private var query: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
         kSecAttrAccount as String: "desktop-pending-revocations", kSecAttrSynchronizable as String: false,
         kSecUseDataProtectionKeychain as String: false]
    }
    func load() throws -> [DesktopRevocation] {
        var lookup = query; lookup[kSecReturnData as String] = true; lookup[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        let result = SecItemCopyMatching(lookup as CFDictionary, &item)
        if result == errSecItemNotFound { return [] }
        guard result == errSecSuccess, let data = item as? Data else { throw RealtimeDevicePairingError.unavailable }
        return try JSONDecoder().decode([DesktopRevocation].self, from: data)
    }
    func save(_ intents: [DesktopRevocation]) throws {
        if intents.isEmpty {
            let result = SecItemDelete(query as CFDictionary)
            guard result == errSecSuccess || result == errSecItemNotFound else { throw RealtimeDevicePairingError.unavailable }
            return
        }
        let data = try JSONEncoder().encode(intents)
        let result = SecItemUpdate(query as CFDictionary, [kSecValueData as String: data] as CFDictionary)
        if result == errSecSuccess { return }
        guard result == errSecItemNotFound else { throw RealtimeDevicePairingError.unavailable }
        var item = query; item[kSecValueData as String] = data
        item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        guard SecItemAdd(item as CFDictionary, nil) == errSecSuccess else { throw RealtimeDevicePairingError.unavailable }
    }
}
