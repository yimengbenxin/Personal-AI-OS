import SwiftUI

struct YimiModelMacAuthorizationView: View {
    @ObservedObject var model: AssistantModelSettingsModel
    var body: some View {
        List {
            Section {
                Text("授权一次后，这台 Mac 可用 Touch ID 独立修改模型设置。此授权不包含支付。")
                    .font(.subheadline).foregroundStyle(Yimi.ink2)
                Button("刷新待授权 Mac") { Task { await model.refreshPendingMacs() } }
                    .frame(minHeight: 44).disabled(model.busy || !model.connected)
            }
            Section("待授权设备") {
                if model.pendingMacs.isEmpty { Text("没有待授权的 Mac").foregroundStyle(Yimi.ink2) }
                ForEach(model.pendingMacs) { mac in
                    VStack(alignment: .leading, spacing: 8) {
                        Text(mac.label ?? mac.device_id).font(.headline)
                        Text(mac.device_id).font(.caption).textSelection(.enabled)
                        LabeledContent("用途", value: mac.purpose)
                        if let fingerprint = mac.key_sha256 {
                            Text("公钥指纹").font(.caption).foregroundStyle(Yimi.ink2)
                            Text(fingerprint).font(.caption.monospaced()).textSelection(.enabled)
                        }
                        Button("核对指纹并查看授权") { Task { await model.prepareAuthorization(mac) } }
                            .frame(minHeight: 44).disabled(!model.canWrite || model.busy || mac.key_sha256 == nil)
                            .accessibilityIdentifier("modelSettings.authorize." + mac.device_id)
                    }.padding(.vertical, 6)
                }
            }
            if let error = model.error { Section { Text(error).foregroundStyle(Yimi.danger) } }
        }.navigationTitle("授权 Mac").tint(Yimi.klein)
            .task { await model.refreshPendingMacs() }
            .refreshable { await model.refreshPendingMacs() }
    }
}
