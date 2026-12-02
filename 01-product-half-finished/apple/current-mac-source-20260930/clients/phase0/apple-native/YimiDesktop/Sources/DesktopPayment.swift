import Combine
import CryptoKit
import Foundation
import LocalAuthentication
import SwiftUI

@MainActor final class DesktopPaymentModel: ObservableObject {
    @Published private(set) var enabled = false
    var deviceID: String? { pairing?.deviceID }
    @Published private(set) var cards: [CentralPaymentCard] = []
    @Published private(set) var busy = false
    @Published private(set) var error: String?
    @Published private(set) var submitted = Set<String>()
    @Published private(set) var confirmedPayment: String?
    private var binding: CentralTransportBinding?
    private var pairing: RealtimeDevicePairing?
    private var recipient: (() throws -> Curve25519.KeyAgreement.PrivateKey)?
    var send: ((Data, String) async throws -> CentralTextPacket)?
    private let makeKeys: (String) -> AssistantPaymentKeys

    init(makeKeys: @escaping (String) -> AssistantPaymentKeys) { self.makeKeys = makeKeys }

    func connect(_ coordinator: AssistantSessionCoordinator, pairing: RealtimeDevicePairing,
                 recipient: @escaping () throws -> Curve25519.KeyAgreement.PrivateKey) {
        self.pairing = pairing; self.recipient = recipient
        send = { try await coordinator.paymentChannel.request($0, id: $1, timeout: 30) }
    }
    func receive(_ event: AssistantPaymentEvent) {
        switch event {
        case .attached(let binding): self.binding = binding; Task { await refresh() }
        case .detached, .failed: binding = nil; enabled = false; cards = []; confirmedPayment = nil; submitted = []
        case .output(let packet):
            do {
                guard let binding, try packet.fields.value("session_id", as: String.self) == binding.sessionID else { return }
                guard packet.unsupportedPaymentWireVersion == nil else { throw CentralTextError.invalidPacket }
                switch try packet.fields.value("operation", as: String.self) {
                case "payment_mac_state":
                    let state = try JSONDecoder().decode(CentralMacPaymentState.self, from: packet.bytes)
                    enabled = state.enabled
                case "payment_cards":
                    let state = try JSONDecoder().decode(CentralPaymentCards.self, from: packet.bytes)
                    if state.complete { cards = state.cards; submitted.subtract(state.cards.filter { !$0.state.canDecide }.map(\.id)) }
                default: break
                }
            } catch { self.error = "付款信息未能读取，请重新连接"; enabled = false; cards = [] }
        }
    }
    func refresh() async {
        await perform {
            let packet = try await self.request("payment_mac_get", fields: [:], query: true)
            self.receive(.output(packet))
        }
    }
    private func register(context: LAContext) async throws {
        guard let binding, let pairing, pairing.deviceID == binding.deviceID, let recipient else { throw CentralTextError.unavailable }
        let packet = try await request("payment_challenge_get", fields: ["purpose": "mac_payment_publish_key"], query: true)
        guard self.binding == binding else { throw CentralTextError.contextChanged() }
        let key = try makeKeys(pairing.deviceID).enrollmentPublicKey(role: .macPayment, context: context)
        let challenge = try JSONDecoder().decode(AssistantModelSettingsWire.KeyChallenge.self, from: packet.bytes)
        var fields = try AssistantModelSettingsWire.publication(publicKey: key, recipient: recipient(), challenge: challenge,
            deviceID: pairing.deviceID, principalID: pairing.userID, domain: "mac_payment")
        fields.removeValue(forKey: "request")
        fields["public_x963_b64"] = key.base64EncodedString()
        _ = try await request("payment_mac_publish_key", fields: fields)
        let state = try await request("payment_mac_get", fields: [:], query: true)
        receive(.output(state))
    }
    func decide(_ card: CentralPaymentCard, pay: Bool) async {
        guard card.state.canDecide, !submitted.contains(card.id) else { return }
        await perform {
            guard let binding = self.binding else { throw CentralTextError.unavailable }
            var fields: [String: Any] = ["payment_id": card.id, "decision": pay ? "pay" : "cancel"]
            if pay {
                let context = try await DesktopModelSettingsIdentity.context(reason: "付款 ¥\(AssistantPayment.amount(card.amount_fen)) 给\(card.payee ?? card.app)")
                defer { context.invalidate() }
                let keys = self.makeKeys(binding.deviceID)
                var needsRegistration = !self.enabled
                if !needsRegistration {
                    do { _ = try keys.publicKey(role: .macPayment, context: context) }
                    catch AssistantPaymentKeys.KeyError.missing { needsRegistration = true }
                }
                if needsRegistration { try await self.register(context: context) }
                guard self.binding == binding, self.enabled else { throw CentralTextError.contextChanged() }
                let statement = try AssistantPayment.decisionStatement(deviceID: binding.deviceID, card: card)
                fields.merge(AssistantPayment.signedFields(statement: statement,
                    signature: try keys.sign(statement, role: .macPayment, context: context))) { _, new in new }
            }
            self.submitted.insert(card.id)
            do {
                let receipt = try await self.request("payment_decide", fields: fields)
                if try receipt.fields.value("confirmation_surface", as: String.self) == "mac" { self.confirmedPayment = card.id }
            }
            catch {
                // "Submitted" lasts only while this reply is awaited; the latest payment_cards snapshot decides the buttons.
                self.submitted.remove(card.id)
                if case AssistantPaymentChannelError.notDispatched(let reason) = error { throw reason }
                throw error
            }
        }
    }
    private func request(_ operation: String, fields: [String: Any], query: Bool = false) async throws -> CentralTextPacket {
        guard let send, let binding else { throw AssistantPaymentChannelError.notDispatched(CentralTextError.unavailable) }
        let id = "mac-payment-" + UUID().uuidString.lowercased()
        var fields = fields; fields[query ? "request_id" : "control_id"] = id
        let packet = try await send(AssistantCentralTextWire.encode(operation, fields: fields), id)
        guard self.binding == binding else { throw CentralTextError.contextChanged() }
        if operation != "payment_mac_get", operation != "payment_challenge_get" {
            let receipt = try JSONDecoder().decode(CentralPaymentReceipt.self, from: packet.bytes)
            guard receipt.ok else { throw DesktopPaymentError.refused(receipt.error_code ?? "PAYMENT_NOT_PENDING") }
        }
        return packet
    }
    private func perform(_ action: () async throws -> Void) async {
        guard !busy else { return }; busy = true; error = nil
        defer { busy = false }
        do { try await action() }
        catch DesktopPaymentError.refused(let code) { error = AssistantPayment.errorLine(code) }
        catch let error as LAError where error.code == .biometryNotAvailable || error.code == .biometryNotEnrolled {
            self.error = "这台 Mac 的 Touch ID 不可用，请检查系统设置后重试。"
        }
        catch { self.error = "这次付款操作未确认，请检查状态后再试" }
    }
    private enum DesktopPaymentError: Error { case refused(String) }
}

struct DesktopPaymentCard: View {
    @ObservedObject var payment: DesktopPaymentModel
    let card: CentralPaymentCard
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("¥" + AssistantPayment.amount(card.amount_fen)).font(.title2).monospacedDigit()
            Text(card.payee ?? card.app).font(.headline)
            Text(card.items.joined(separator: "、"))
            if card.state.canDecide {
                HStack {
                    Button("取消付款") { Task { await payment.decide(card, pay: false) } }
                    Button("用 Touch ID 付款") { Task { await payment.decide(card, pay: true) } }
                }.disabled(payment.busy || payment.submitted.contains(card.id))
            } else { Text(card.state.title).font(.caption) }
            if let error = payment.error { Text(error).foregroundStyle(Yimi.danger) }
            if payment.confirmedPayment == card.id { Text("主人在 Mac 上确认").font(.caption) }
        }.padding(16).frame(maxWidth: 420, alignment: .leading).background(Yimi.tint, in: RoundedRectangle(cornerRadius: 14))
    }
}
