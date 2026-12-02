import SwiftUI

struct YimiModelSettingsView: View {
    @ObservedObject var model: AssistantModelSettingsModel
    @State private var chosenProvider: ModelSettingsProvider?

    var body: some View {
        List {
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
                        NavigationLink(role.displayName + " · " + display.advancedRouteName(role)) {
                            YimiModelRoleView(model: model, role: role) { chosenProvider = $0 }
                        }
                    }
                }
                Section("服务商") {
                    ForEach(display.providers) { provider in
                        DisclosureGroup {
                            ForEach(display.models(for: provider)) { item in
                                NavigationLink(item.id) { YimiModelDetailView(model: model, group: item) { chosenProvider = $0 } }
                            }
                            ForEach(display.aliases(of: provider).filter { $0.credential_ref != provider.credential_ref }) { alias in
                                NavigationLink("手机执行器 · " + display.credentialStatus(alias)) {
                                    YimiModelProviderView(model: model, provider: alias)
                                }
                            }
                            NavigationLink("服务商设置") { YimiModelProviderView(model: model, provider: provider) }
                        } label: {
                            VStack(alignment: .leading, spacing: 4) {
                                Text(provider.display_name)
                                Text(display.credentialStatus(provider)).font(.caption).foregroundStyle(Yimi.ink2)
                            }
                        }
                    }
                    NavigationLink("添加服务商") { YimiModelProviderView(model: model, provider: nil) }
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
            if let message = model.message { Section { Text(message).foregroundStyle(Yimi.ink2) } }
            if let error = model.error { Section { Text(error).foregroundStyle(Yimi.danger) } }
        }
        .navigationTitle("模型与密钥").navigationBarTitleDisplayMode(.inline)
        .tint(Yimi.klein).scrollContentBackground(.hidden).background(Yimi.ground)
        .toolbar { ToolbarItem(placement: .primaryAction) {
            Menu { NavigationLink("授权 Mac") { YimiModelMacAuthorizationView(model: model) } }
                label: { Image(systemName: "ellipsis.circle") }
                .accessibilityLabel("更多设置")
        } }
        .task { await model.open() }.refreshable { await model.refresh() }
        .sheet(item: $chosenProvider) { provider in
            VStack {
                HStack {
                    Text(provider.display_name).font(.headline)
                    Spacer()
                    Button("关闭") { chosenProvider = nil }
                }.padding()
                YimiModelProviderView(model: model, provider: provider)
            }
        }
        .sheet(isPresented: Binding(get: { model.review != nil && chosenProvider == nil }, set: { if !$0 { model.discardReview() } })) {
            YimiModelSettingsConfirmationSheet(model: model)
        }
    }
}
