import SwiftUI

struct DesktopModelSettingsView: View {
    @ObservedObject var model: AssistantModelSettingsModel
    var onPublishKey: ((Bool) async -> Void)? = nil
    @State private var chosenModel: ModelSettingsModelGroup?
    @State private var chosenProvider: ModelSettingsProvider?
    @State private var addingProvider = false
    @Environment(\.desktopRendering) private var rendering

    var body: some View {
        DesktopContentForm {
            if model.connected, model.snapshot != nil, (!model.authorized || model.needsKeyReplacement), let onPublishKey {
                Section {
                    Text(model.needsKeyReplacement ? "安全密钥不可用，请用 Touch ID 重新登记。" : "用 Touch ID 登记这台 Mac，之后即可在这里修改设置。")
                    Button(model.needsKeyReplacement ? "用 Touch ID 重新登记这台 Mac" : "用 Touch ID 登记这台 Mac") { Task { await onPublishKey(model.needsKeyReplacement) } }
                        .disabled(model.busy || !model.connected)
                        .accessibilityIdentifier("modelSettings.mac.publishKey")
                }
            }
            if let snapshot = model.snapshot {
                let display = ModelSettingsPresentation(snapshot: snapshot)
                Section("主脑") {
                    if let role = display.role("brain") {
                        ModelSettingsRoutePicker(model: model, role: role) { chosenProvider = $0 }
                    } else { Text("尚未设置主脑").foregroundStyle(Yimi.ink2) }
                }
                Section("通话") {
                    ModelSettingsRoutePicker(model: model, role: display.callRole ?? .optionalCallVoice) { chosenProvider = $0 }
                }
                Section("子代理") {
                    if let role = display.role("delegation") {
                        ModelSettingsRoutePicker(model: model, role: role) { chosenProvider = $0 }
                    } else { Text("尚未设置子代理").foregroundStyle(Yimi.ink2) }
                }
                Section("高级") {
                    ForEach(display.advancedRoles, id: \.key) { role in
                        DisclosureGroup(role.displayName + " · " + display.advancedRouteName(role)) {
                            ModelSettingsRoutePicker(model: model, role: role) { chosenProvider = $0 }
                        }
                    }
                }
                Section("服务商") {
                    ForEach(display.providers) { provider in
                        DisclosureGroup {
                            ForEach(display.models(for: provider)) { item in
                                Button(item.id) { chosenModel = item }
                            }
                            ForEach(display.aliases(of: provider).filter { $0.credential_ref != provider.credential_ref }) { alias in
                                Button("手机执行器 · " + display.credentialStatus(alias)) { chosenProvider = alias }
                            }
                            Button("服务商设置…") { chosenProvider = provider }.disabled(!model.canWrite || model.busy)
                                .accessibilityIdentifier("modelSettings.provider." + provider.id)
                        } label: {
                            HStack { Text(provider.display_name); Spacer(); Text(display.credentialStatus(provider)).foregroundStyle(Yimi.ink2) }
                        }
                    }
                    Button("添加服务商…") { addingProvider = true }.disabled(!model.canWrite || model.busy)
                }
                Section("用量") {
                    if let usage = snapshot.usage {
                        Text("今天约 ¥" + (usage.known_cny + usage.estimated_cny).formatted(.number.precision(.fractionLength(2))) +
                            (usage.unknown_attempts > 0 || usage.foreign_currency_attempts > 0 ? "（部分费用未知）" : ""))
                        Text("每天超过 ¥\(usage.threshold_cny.formatted()) 提醒我").foregroundStyle(Yimi.ink2)
                        if usage.paused {
                            HStack {
                                Text("今天的付费工作已暂停")
                                Button("继续") { Task { await model.prepareResume() } }.disabled(!model.canWrite || model.busy)
                                    .accessibilityIdentifier("modelSettings.usage.resume")
                            }
                        }
                    } else { Text("暂无用量信息").foregroundStyle(Yimi.ink2) }
                }
                if snapshot.integrity?.blocked == true { Text("设置暂不可用，需要修复存储记录。").foregroundStyle(Yimi.danger) }
                if let failure = snapshot.groups.values.compactMap(\.failureText).first { Text(failure).foregroundStyle(Yimi.danger) }
            } else { Text(model.connected ? "暂未取得设置" : "连接依米后查看模型设置").foregroundStyle(Yimi.ink2) }
            if let message = model.message { Text(message).foregroundStyle(Yimi.ink2) }
            if let error = model.error { Text(error).foregroundStyle(Yimi.danger).textSelection(.enabled) }
        }
        .formStyle(.grouped).tint(Yimi.klein).foregroundStyle(Yimi.ink).background(Yimi.paper)
        .navigationTitle("模型与密钥").frame(minWidth: 580, minHeight: 430)
        .task(id: model.connected) { if !rendering, model.connected { await model.open() } }
        .sheet(item: $chosenModel) { item in DesktopModelDetailView(model: model, group: item) }
        .sheet(item: $chosenProvider) { provider in DesktopModelKeyView(model: model, provider: provider) }
        .sheet(isPresented: $addingProvider) { DesktopModelKeyView(model: model, provider: nil) }
        .sheet(isPresented: Binding(get: { model.review != nil && chosenModel == nil && chosenProvider == nil && !addingProvider }, set: { if !$0 { model.discardReview() } })) {
            if let review = model.review { DesktopModelSettingsReviewView(model: model, review: review) }
        }
    }
}
