import LocalAuthentication
import SwiftUI

enum DesktopOwnerAuthentication {
    static func isTouchIDAvailable() -> Bool {
        let context = LAContext()
        var error: NSError?
        return context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &error)
            && context.biometryType == .touchID
    }

    /// Biometrics only. A password or an unlocked desktop does not confirm the speaker.
    static func touchID() async throws {
        let context = LAContext()
        context.localizedFallbackTitle = ""
        var error: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &error),
              context.biometryType == .touchID else { throw LAError(.biometryNotAvailable) }
        guard try await context.evaluatePolicy(.deviceOwnerAuthenticationWithBiometrics,
            localizedReason: "确认是你本人，并同意这次操作") else { throw LAError(.authenticationFailed) }
    }
}

struct DesktopVoiceConfirmationCards: View {
    @ObservedObject var model: DesktopAppModel
    var touchIDAvailable: () -> Bool = DesktopOwnerAuthentication.isTouchIDAvailable
    @State private var expiry = Date()
    var body: some View {
        let confirmations = model.voiceConfirmations.filter { $0.deadline > max(expiry, Date()) }
        let deadline = confirmations.map(\.deadline).min()
        let hasTouchID = touchIDAvailable()
        VStack(alignment: .leading, spacing: 10) {
            ForEach(confirmations) { item in
                VStack(alignment: .leading, spacing: 8) {
                    Text(item.isNativeApproval ? (item.purpose == "send" ? "确认发送" : "确认操作") : "刚才是你吗？").font(.headline)
                    if let text = item.text { Text(text).textSelection(.enabled) }
                    HStack {
                        if item.isNativeApproval {
                            Button(item.purpose == "send" ? "发送" : "允许") { Task { await model.confirmVoice(item.id, choice: .approve) } }
                                .accessibilityIdentifier("desktop.voice-confirm.approve.\(item.id)")
                            Button(item.purpose == "send" ? "不发" : "拒绝") { Task { await model.confirmVoice(item.id, choice: .deny) } }
                                .accessibilityIdentifier("desktop.voice-confirm.deny.\(item.id)")
                        } else if hasTouchID {
                            Button("确认是我 · Touch ID") { Task { await model.confirmVoice(item.id) } }
                                .accessibilityIdentifier("desktop.voice-confirm.identity.\(item.id)")
                        } else {
                            Text("这台 Mac 当前无 Touch ID，请在 iPhone 上确认。")
                                .font(.callout).foregroundStyle(Yimi.ink2)
                        }
                        if model.voiceConfirmationPending(item.id) { ProgressView().controlSize(.small) }
                    }.disabled(!model.connected || model.voiceConfirmationPending(item.id))
                }.padding(12).frame(maxWidth: .infinity, alignment: .leading)
                    .background(Yimi.surface, in: RoundedRectangle(cornerRadius: 10))
                    .accessibilityIdentifier("desktop.voice-confirm.card.\(item.id)")
            }
            if let error = model.voiceConfirmationError { Text(error).font(.caption).foregroundStyle(Yimi.danger) }
        }.padding(.horizontal, 12)
        .task(id: deadline) {
            guard let deadline else { return }
            do { try await Task.sleep(for: .seconds(max(0, deadline.timeIntervalSinceNow))) } catch { return }
            expiry = Date()
            model.objectWillChange.send()
        }
    }
}

struct DesktopConfirmationCard: View {
    let confirmation: CentralPendingConfirmation
    @State private var receivedAt = Date()
    @State private var expired = false
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Label("等待你的确认", systemImage: "questionmark.circle").fontWeight(.semibold)
                Spacer()
                Group {
                    if expired { Text("已过期") }
                    else {
                        TimelineView(.periodic(from: receivedAt, by: 1)) { context in
                            let remaining = max(0, confirmation.expires_in_ms / 1000 - Int(context.date.timeIntervalSince(receivedAt)))
                            Text(remaining > 0 ? "还剩 \(remaining / 60):" + String(format: "%02d", remaining % 60) : "已过期")
                        }
                    }
                }.font(.caption).monospacedDigit().foregroundStyle(Yimi.ink2)
            }
            if let text = confirmation.text { Text(text).textSelection(.enabled) }
            Text(confirmation.answer_on == "phone" ? "请在手机上确认。" : "请在发起操作的设备上确认。")
                .font(.callout).foregroundStyle(Yimi.ink2)
        }.padding(16).frame(maxWidth: .infinity, alignment: .leading)
            .background(Yimi.tint, in: RoundedRectangle(cornerRadius: 14))
            .overlay(RoundedRectangle(cornerRadius: 14).stroke(Yimi.tint2))
            .task(id: receivedAt) {
                do { try await Task.sleep(for: .seconds(max(0, receivedAt.addingTimeInterval(Double(confirmation.expires_in_ms) / 1000).timeIntervalSinceNow))) } catch { return }
                expired = true
            }
            .onChange(of: confirmation.expires_in_ms) { _, _ in receivedAt = Date(); expired = false }
    }
}
