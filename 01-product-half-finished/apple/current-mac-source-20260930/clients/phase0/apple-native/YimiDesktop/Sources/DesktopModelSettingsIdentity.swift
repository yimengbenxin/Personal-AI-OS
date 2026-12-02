import LocalAuthentication
import Foundation

enum DesktopModelSettingsIdentity {
    static func context(reason: String) async throws -> LAContext {
        let context = LAContext()
        context.localizedFallbackTitle = ""
        var error: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &error) else {
            if let error { throw error }
            throw LAError(.biometryNotAvailable)
        }
        guard context.biometryType == .touchID else { throw LAError(.biometryNotAvailable) }
        guard try await context.evaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, localizedReason: reason) else {
            throw LAError(.authenticationFailed)
        }
        return context
    }
}

extension DesktopAppModel {
    func publishModelSettingsKey(replacing: Bool = false) async {
        do {
            guard let pairing, let store = pairingController?.store else { throw ModelSettingsError.changed }
            await modelSettings.publishMacKey(principalID: pairing.userID) {
                let context = try await DesktopModelSettingsIdentity.context(reason: replacing ? "重新登记这台 Mac 的模型设置签名密钥" : "登记这台 Mac 的模型设置签名密钥")
                defer { context.invalidate() }
                let storage = makeSecureStorage(pairing.deviceID)
                let key = try replacing ? storage.replace(.modelSettings, context: context).publicKey()
                    : AssistantPaymentKeys(deviceID: pairing.deviceID, storage: storage).enrollmentPublicKey(role: .modelSettings, context: context)
                return (key, try store.loadOrCreateRecipientPrivateKey())
            }
        } catch { modelSettings.reportError(error) }
    }
}
