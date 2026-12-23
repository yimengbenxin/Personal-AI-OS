import Combine
import CryptoKit
import Foundation
import LocalAuthentication
import SwiftUI

@MainActor final class DesktopPaymentModel: ObservableObject {
    @Published private(set) var enabled = false
    var deviceID: String? { pairing?.deviceID }
    @Published private(set) var cards: [CentralPaymentCard] = []
    @Published private(set) var receivedAt = Date()
    @Published private(set) var busy = false
    @Published private(set) var error: String?
    @Published private(set) var submitted = Set<String>()
    @Published private(set) var confirmedPayment: String?
    private var touchIDOverride: Bool?
    var touchIDAvailable: Bool {
        get { touchIDOverride ?? DesktopOwnerAuthentication.isTouchIDAvailable() }
        set { objectWillChange.send(); touchIDOverride = newValue }
    }
    private var binding: CentralTransportBinding?
    private var pairing: RealtimeDevicePairing?
    private var recipient: (() throws -> Curve25519.KeyAgreement.PrivateKey)?
    private var attemptGeneration: UInt64 = 0
    private var hasCardSnapshot = false
    var send: ((Data, String) async throws -> CentralTextPacket)?
    var authenticate: (String) async throws -> LAContext = DesktopModelSettingsIdentity.context
    private let makeKeys: (String) -> AssistantPaymentKeys

    init(makeKeys: @escaping (String) -> AssistantPaymentKeys) {
        self.makeKeys = makeKeys
    }

    nonisolated static func resultLine(_ state: CentralPaymentState, orderCancel: String?) -> String {
        switch state {
        case .paid: return "收银台已显示支付成功"
        case .outcome_unknown: return "点了付款但没看到结果，已停止。请核对平台订单，不会再付一次。"
        case .superseded: return "金额变了，旧卡已作废。请查看新金额的付款卡。"
        case .cancelled, .expired, .failed:
            switch orderCancel {
            case "done": return "没有付款 · 平台订单也取消了"
            case "pending": return "没有付款 · 正在取消平台订单"
            case "failed": return "没有付款 · 平台订单没取消成功，请去平台核对"
            case "not_attempted": return "没有付款 · 未能取消平台订单，请去平台核对"
            case "not_needed": return "没有付款 · 请到平台完成验证并核对订单"
            default: return "没有付款 · 平台订单状态尚未确认"
            }
        default: return state.title
        }
    }

    nonisolated static func autoPendingRemainingSeconds(autoInMilliseconds: Int?, receivedAt: Date, now: Date) -> Int {
        max(0, Int(ceil(Double(autoInMilliseconds ?? 0) / 1000 - max(0, now.timeIntervalSince(receivedAt)))))
    }

    func connect(_ coordinator: AssistantSessionCoordinator, pairing: RealtimeDevicePairing,
                 recipient: @escaping () throws -> Curve25519.KeyAgreement.PrivateKey) {
        self.pairing = pairing; self.recipient = recipient
        send = { try await coordinator.paymentChannel.request($0, id: $1, timeout: 30) }
    }
    func receive(_ event: AssistantPaymentEvent) {
        switch event {
        case .attached(let binding): self.binding = binding; Task { await refresh() }
        case .detached, .failed:
            attemptGeneration &+= 1
            binding = nil; enabled = false; cards = []; hasCardSnapshot = false; confirmedPayment = nil; submitted = []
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
                    if state.complete {
                        cards = state.cards
                        hasCardSnapshot = true
                        receivedAt = Date()
                        submitted.subtract(state.cards.filter { !$0.state.canDecide }.map(\.id))
                    }
                default: break
                }
            } catch {
                attemptGeneration &+= 1
                self.error = "付款信息未能读取，请重新连接"; enabled = false; cards = []; hasCardSnapshot = false
            }
        }
    }
    private func isCurrentDecidable(_ card: CentralPaymentCard) -> Bool {
        guard hasCardSnapshot else { return card.state.canDecide }
        guard let current = cards.first(where: { $0.id == card.id }) else { return false }
        return current.state.canDecide && current.version == card.version
            && current.amount_fen == card.amount_fen && current.decision_nonce == card.decision_nonce
    }
    func refresh() async {
        await perform(exclusive: true) {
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
        if !pay { attemptGeneration &+= 1 }
        let attempt = attemptGeneration
        await perform(exclusive: pay) {
            guard let binding = self.binding else { throw CentralTextError.unavailable }
            if pay {
                guard self.attemptGeneration == attempt, !self.submitted.contains(card.id), self.isCurrentDecidable(card) else { return }
            }
            var fields: [String: Any] = ["payment_id": card.id, "decision": pay ? "pay" : "cancel"]
            if pay {
                let context = try await self.authenticate("付款 ¥\(AssistantPayment.amount(card.amount_fen)) 给\(card.payee ?? card.app)")
                defer { context.invalidate() }
                guard self.attemptGeneration == attempt, !self.submitted.contains(card.id) else { return }
                guard self.binding == binding, self.isCurrentDecidable(card) else { throw CentralTextError.contextChanged() }
                let keys = self.makeKeys(binding.deviceID)
                var needsRegistration = !self.enabled
                if !needsRegistration {
                    do { _ = try keys.publicKey(role: .macPayment, context: context) }
                    catch AssistantPaymentKeys.KeyError.missing { needsRegistration = true }
                }
                if needsRegistration { try await self.register(context: context) }
                guard self.attemptGeneration == attempt, !self.submitted.contains(card.id) else { return }
                guard self.binding == binding, self.enabled, self.isCurrentDecidable(card) else { throw CentralTextError.contextChanged() }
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
    private func perform(exclusive: Bool = true, _ action: () async throws -> Void) async {
        if exclusive {
            guard !busy else { return }
            busy = true
        }
        error = nil
        defer { if exclusive { busy = false } }
        do { try await action() }
        catch DesktopPaymentError.refused(let code) { error = AssistantPayment.errorLine(code) }
        catch let error as LAError where error.code == .biometryNotAvailable {
            self.error = "这台 Mac 当前没有可用的 Touch ID，请在 iPhone 上确认付款；若需取消，可直接点「取消付款」。"
        }
        catch let error as LAError where error.code == .biometryNotEnrolled || error.code == .biometryLockout {
            self.error = "这台 Mac 的 Touch ID 不可用，请检查系统设置后重试。"
        }
        catch { self.error = "这次付款操作未确认，请检查状态后再试" }
    }
    private enum DesktopPaymentError: Error { case refused(String) }
}

struct DesktopPaymentCard: View {
    @ObservedObject var payment: DesktopPaymentModel
    let card: CentralPaymentCard
    @Environment(\.desktopRendering) private var rendering
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("¥" + AssistantPayment.amount(card.amount_fen)).font(.title2).monospacedDigit()
            Text(card.payee ?? card.app).font(.headline)
            Text(card.items.joined(separator: "、"))
            if let delivery = card.delivery {
                Text("送到：" + delivery).font(.callout).foregroundStyle(Yimi.ink2)
            }
            if card.state == .auto_pending {
                if rendering {
                    autoPendingText(at: payment.receivedAt)
                } else {
                    TimelineView(.periodic(from: .now, by: 0.2)) { clock in
                        autoPendingText(at: clock.date)
                    }
                }
            }
            if card.state.canDecide {
                let hasTouchID = payment.touchIDAvailable
                HStack {
                    Button("取消付款") { Task { await payment.decide(card, pay: false) } }
                        .disabled(payment.submitted.contains(card.id))
                    Button("用 Touch ID 付款") { Task { await payment.decide(card, pay: true) } }
                        .disabled(!hasTouchID || payment.busy || payment.submitted.contains(card.id))
                }
                if !hasTouchID {
                    Text("这台 Mac 当前无 Touch ID，请在 iPhone 上确认付款")
                        .font(.caption).foregroundStyle(Yimi.ink2)
                }
            } else if card.state.isTerminal {
                Text(DesktopPaymentModel.resultLine(card.state, orderCancel: card.result?.order_cancel))
                    .font(.caption).foregroundStyle(Yimi.ink2)
            } else {
                Text(card.state.title).font(.caption)
            }
            if let error = payment.error { Text(error).foregroundStyle(Yimi.danger) }
            if payment.confirmedPayment == card.id { Text("主人在 Mac 上确认").font(.caption) }
        }.padding(16).frame(maxWidth: 420, alignment: .leading).background(Yimi.tint, in: RoundedRectangle(cornerRadius: 14))
    }

    private func autoPendingText(at date: Date) -> some View {
        let seconds = DesktopPaymentModel.autoPendingRemainingSeconds(
            autoInMilliseconds: card.auto_in_ms, receivedAt: payment.receivedAt, now: date
        )
        return Text(seconds > 0 ? "\(seconds) 秒后自动付款 · 现在还可取消" : "正在等待付款结果")
            .font(.callout).monospacedDigit().foregroundStyle(Yimi.ink2)
    }
}
