import Foundation
import Security
import LocalAuthentication

protocol AssistantSecureEnclaveKey {
    func publicKey() throws -> Data
    func sign(_ bytes: Data) throws -> Data
}

protocol AssistantSecureEnclaveKeyStorage {
    func existing(_ role: AssistantPaymentKeys.Role, context: LAContext?) throws -> (any AssistantSecureEnclaveKey)?
    func create(_ role: AssistantPaymentKeys.Role, context: LAContext?) throws -> any AssistantSecureEnclaveKey
}

/// Hardware keys are scoped to the paired identity. Existing-key operations never rotate a missing key.
protocol AssistantPaymentSigning {
    func publicKey(role: AssistantPaymentKeys.Role, context: LAContext?) throws -> Data
    func sign(_ bytes: Data, role: AssistantPaymentKeys.Role, context: LAContext?) throws -> Data
    func registration(controlID: String, deviceID: String, nonce: String, role: AssistantPaymentKeys.Role, context: LAContext?) throws -> Data
}

struct AssistantPaymentKeys: AssistantPaymentSigning {
    enum Role: String { case device, user, modelSettings = "model_settings", macPayment = "mac_payment" }
    enum KeyError: Error { case missing, security(OSStatus), unavailable }
    let deviceID: String
    let storage: any AssistantSecureEnclaveKeyStorage

    private func existing(_ role: Role, context: LAContext?) throws -> any AssistantSecureEnclaveKey {
        guard let key = try storage.existing(role, context: context) else { throw KeyError.missing }
        return key
    }
    private func createForRegistration(_ role: Role, context: LAContext?) throws -> any AssistantSecureEnclaveKey {
        if let key = try storage.existing(role, context: context) { return key }
        return try storage.create(role, context: context)
    }
    func publicKey(role: Role, context: LAContext? = nil) throws -> Data {
        try existing(role, context: context).publicKey()
    }
    /// Explicit enrollment reuses this key on later publication attempts.
    func enrollmentPublicKey(role: Role, context: LAContext) throws -> Data {
        try createForRegistration(role, context: context).publicKey()
    }
    func sign(_ bytes: Data, role: Role, context: LAContext? = nil) throws -> Data {
        try existing(role, context: context).sign(bytes)
    }
    /// Caller invokes only when the authority reports this role is unregistered.
    /// User-key registration reuses the caller's authenticated context and requires the existing device key.
    func registration(controlID: String, deviceID: String, nonce: String, role: Role, context: LAContext? = nil) throws -> Data {
        guard deviceID == self.deviceID, role != .modelSettings, role != .macPayment, role != .user || context != nil else { throw KeyError.unavailable }
        let deviceKey = role == .user ? try existing(.device, context: nil) : nil
        _ = try createForRegistration(role, context: context)
        // Reload the new private key with the same authenticated context used for app unlock.
        let key = try existing(role, context: context)
        let publicKey = try key.publicKey()
        let statement = try AssistantPayment.keyRegistrationStatement(deviceID: deviceID, nonce: nonce, role: role.rawValue, publicKey: publicKey)
        var fields = AssistantPayment.signedFields(statement: statement, signature: try key.sign(statement))
        fields["control_id"] = controlID
        fields["role"] = role.rawValue
        fields["public_x963_b64"] = publicKey.base64EncodedString()
        if let deviceKey { fields["device_signature_b64"] = try deviceKey.sign(statement).base64EncodedString() }
        return try AssistantCentralTextWire.encode("payment_keys_register", fields: fields)
    }
}

struct KeychainSecureEnclaveKeyStorage: AssistantSecureEnclaveKeyStorage {
    let deviceID: String

    private func tag(_ role: AssistantPaymentKeys.Role) -> Data {
        Data(("com.personalaios.payment.v1." + deviceID + "." + role.rawValue).utf8)
    }
    func existing(_ role: AssistantPaymentKeys.Role, context: LAContext?) throws -> (any AssistantSecureEnclaveKey)? {
        var query: [String: Any] = [kSecClass as String: kSecClassKey,
            kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
            kSecAttrApplicationTag as String: tag(role), kSecReturnRef as String: true]
        if let context { query[kSecUseAuthenticationContext as String] = context }
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let result else { throw AssistantPaymentKeys.KeyError.security(status) }
        return KeychainSecureEnclaveKey(key: result as! SecKey)
    }
    func create(_ role: AssistantPaymentKeys.Role, context: LAContext?) throws -> any AssistantSecureEnclaveKey {
        var error: Unmanaged<CFError>?
        let flags: SecAccessControlCreateFlags = role == .device ? [.privateKeyUsage]
            : role == .modelSettings ? [.privateKeyUsage, .biometryCurrentSet]
            : role == .macPayment ? [.privateKeyUsage, .biometryAny] : [.privateKeyUsage, .userPresence]
        let protection = role == .user ? kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly : kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        guard let access = SecAccessControlCreateWithFlags(nil, protection, flags, &error) else {
            throw error?.takeRetainedValue() as Error? ?? AssistantPaymentKeys.KeyError.unavailable
        }
        let privateAttributes: [String: Any] = [kSecAttrIsPermanent as String: true,
            kSecAttrApplicationTag as String: tag(role), kSecAttrAccessControl as String: access]
        let attributes: [String: Any] = [kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
            kSecAttrKeySizeInBits as String: 256, kSecAttrTokenID as String: kSecAttrTokenIDSecureEnclave,
            kSecPrivateKeyAttrs as String: privateAttributes]
        guard let key = SecKeyCreateRandomKey(attributes as CFDictionary, &error) else {
            throw error?.takeRetainedValue() as Error? ?? AssistantPaymentKeys.KeyError.unavailable
        }
        return KeychainSecureEnclaveKey(key: key)
    }
}

private struct KeychainSecureEnclaveKey: AssistantSecureEnclaveKey {
    let key: SecKey
    func publicKey() throws -> Data {
        var error: Unmanaged<CFError>?
        guard let publicKey = SecKeyCopyPublicKey(key), let data = SecKeyCopyExternalRepresentation(publicKey, &error) else {
            throw error?.takeRetainedValue() as Error? ?? AssistantPaymentKeys.KeyError.unavailable
        }
        return data as Data
    }
    func sign(_ bytes: Data) throws -> Data {
        var error: Unmanaged<CFError>?
        guard let signature = SecKeyCreateSignature(key, .ecdsaSignatureMessageX962SHA256, bytes as CFData, &error) else {
            throw error?.takeRetainedValue() as Error? ?? AssistantPaymentKeys.KeyError.unavailable
        }
        return signature as Data
    }
}
