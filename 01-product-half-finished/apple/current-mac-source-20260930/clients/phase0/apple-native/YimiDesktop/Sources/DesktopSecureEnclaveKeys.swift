import CryptoKit
import Darwin
import Foundation
import LocalAuthentication
import Security

struct DesktopSecureEnclaveKeyStorage: AssistantSecureEnclaveKeyStorage {
    let deviceID: String
    let directory: URL

    private func path(_ role: AssistantPaymentKeys.Role) -> URL {
        let identity = Data(deviceID.utf8).base64EncodedString().replacingOccurrences(of: "/", with: "_")
        return directory.appendingPathComponent(identity + "." + role.rawValue + ".key")
    }

    func existing(_ role: AssistantPaymentKeys.Role, context: LAContext?) throws -> (any AssistantSecureEnclaveKey)? {
        let data: Data
        do { data = try Data(contentsOf: path(role)) }
        catch let error as CocoaError where error.code == .fileReadNoSuchFile { return nil }
        return try DesktopSecureEnclaveKey(key: SecureEnclave.P256.Signing.PrivateKey(
            dataRepresentation: data, authenticationContext: context))
    }

    func create(_ role: AssistantPaymentKeys.Role, context: LAContext?) throws -> any AssistantSecureEnclaveKey {
        try create(role, context: context, replacing: false)
    }

    func replace(_ role: AssistantPaymentKeys.Role, context: LAContext) throws -> any AssistantSecureEnclaveKey {
        try create(role, context: context, replacing: true)
    }

    private func create(_ role: AssistantPaymentKeys.Role, context: LAContext?, replacing: Bool) throws -> any AssistantSecureEnclaveKey {
        let flags: SecAccessControlCreateFlags
        switch role {
        case .modelSettings: flags = [.privateKeyUsage, .biometryCurrentSet]
        case .macPayment: flags = [.privateKeyUsage, .biometryAny]
        default: throw AssistantPaymentKeys.KeyError.unavailable
        }
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
                                                attributes: [.posixPermissions: 0o700])
        var error: Unmanaged<CFError>?
        guard let access = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
                                                           flags, &error) else {
            throw error?.takeRetainedValue() as Error? ?? AssistantPaymentKeys.KeyError.unavailable
        }
        let key = try SecureEnclave.P256.Signing.PrivateKey(accessControl: access, authenticationContext: context)
        let temporary = directory.appendingPathComponent(".key-" + UUID().uuidString)
        let fd = open(temporary.path, O_WRONLY | O_CREAT | O_EXCL, 0o600)
        guard fd >= 0 else { throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno)) }
        defer { unlink(temporary.path) }
        let file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        do {
            guard fchmod(fd, 0o600) == 0 else {
                throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
            }
            try file.write(contentsOf: key.dataRepresentation)
            try file.close()
        } catch {
            file.closeFile()
            throw error
        }
        if replacing {
            guard rename(temporary.path, path(role).path) == 0 else {
                throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
            }
        } else if link(temporary.path, path(role).path) != 0 {
            let code = errno
            if code == EEXIST, let winner = try existing(role, context: context) { return winner }
            throw NSError(domain: NSPOSIXErrorDomain, code: Int(code))
        }
        return DesktopSecureEnclaveKey(key: key)
    }
}

private struct DesktopSecureEnclaveKey: AssistantSecureEnclaveKey {
    let key: SecureEnclave.P256.Signing.PrivateKey

    func publicKey() throws -> Data { key.publicKey.x963Representation }
    func sign(_ bytes: Data) throws -> Data { try key.signature(for: bytes).derRepresentation }
}
