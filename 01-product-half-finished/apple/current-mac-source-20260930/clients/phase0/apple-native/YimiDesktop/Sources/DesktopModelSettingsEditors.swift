import SwiftUI

struct DesktopModelKeyView: View {
    @ObservedObject var model: AssistantModelSettingsModel
    let provider: ModelSettingsProvider?
    var onReview: (() -> Void)? = nil
    @Environment(\.dismiss) private var dismiss
    @Environment(\.desktopRendering) private var rendering
    @State private var key = ""
    @State private var preset: ModelSettingsProviderPreset = .openAI
    @State private var name = ""
    @State private var address = ""
    @State private var modelID = ""
    @State private var voice = ""
    @State private var catalog: ModelSettingsCatalog?

    var body: some View {
        VStack {
            Text(provider?.display_name ?? "添加服务商").font(.title2)
            if let snapshot = model.snapshot {
                let display = ModelSettingsPresentation(snapshot: snapshot)
                let selected = provider ?? preset.provider(name: name, address: address)
                DesktopContentForm {
                    Section("密钥") {
                        if let provider { Text(display.credentialStatus(provider)) }
                        else {
                            Picker("服务商", selection: $preset) {
                                ForEach(ModelSettingsProviderPreset.allCases) { item in
                                    if item == .other || !snapshot.providers.contains(where: { $0.id == item.provider().id }) {
                                        Text(item.rawValue).tag(item)
                                    }
                                }
                            }
                            if preset == .other {
                                TextField("名称", text: $name)
                                TextField("服务地址", text: $address)
                            }
                        }
                        TextField("验证模型（留空使用目录首项）", text: $modelID)
                        if ["openai_live", "dashscope_realtime"].contains(selected.wire_protocol) {
                            TextField("验证声音（留空使用目录首项）", text: $voice)
                        }
                        if rendering { Text("粘贴密钥") }
                        else { SecureField("粘贴密钥", text: $key).accessibilityIdentifier("modelSettings.key.input") }
                        Button("验证并保存") {
                            guard let probe = display.probe(for: selected, catalog: catalog, customModel: modelID, customVoice: voice) else { return }
                            let submission = model.prepareKey(provider: selected, key: &key, probe: probe, adding: provider == nil)
                            Task { await submission?.value; if model.review != nil { dismiss(); onReview?() } }
                        }.disabled(key.isEmpty || !model.canWrite || display.probe(for: selected, catalog: catalog, customModel: modelID, customVoice: voice) == nil ||
                            (provider == nil && preset == .other && (name.isEmpty || address.isEmpty)))
                            .accessibilityIdentifier("modelSettings.key.prepare")
                    }
                    if let provider { ModelSettingsProviderModels(model: model, provider: provider) { dismiss(); onReview?() } }
                    if let error = model.error { Text(error).foregroundStyle(Yimi.danger) }
                }.formStyle(.grouped)
            }
            HStack { Spacer(); Button("关闭") { dismiss() } }.padding()
        }.padding(16).frame(width: 560, height: 650).tint(Yimi.klein).foregroundStyle(Yimi.ink).background(Yimi.paper)
            .task { if let provider, model.authorized { catalog = await model.loadCatalog(providerRef: provider.id) } }
            .onAppear {
                if provider == nil, let snapshot = model.snapshot {
                    preset = ModelSettingsProviderPreset.allCases.first { item in
                        item == .other || !snapshot.providers.contains(where: { $0.id == item.provider().id })
                    } ?? .other
                }
            }
            .onDisappear { key = "" }
    }
}

struct DesktopModelDetailView: View {
    @ObservedObject var model: AssistantModelSettingsModel
    let group: ModelSettingsModelGroup
    @Environment(\.dismiss) private var dismiss
    @Environment(\.desktopRendering) private var rendering
    @State private var role: ModelSettingsRole
    @State private var extra: String
    @State private var fallbackProvider = ""
    @State private var fallbackModel = ""
    @State private var fallbackCatalog: ModelSettingsCatalog?
    @State private var chosenProvider: ModelSettingsProvider?
    @State private var error: String?

    init(model: AssistantModelSettingsModel, group: ModelSettingsModelGroup) {
        self.model = model; self.group = group
        _role = State(initialValue: group.preferred.role)
        _extra = State(initialValue: (try? group.preferred.parameters.extra_body.map { try AssistantModelSettingsWire.pretty($0) }) ?? "")
    }
    private var parameters: Binding<ModelSettingsParameters> {
        Binding(get: { group.preferred.fallbackIndex.map { role.ordered_fallbacks[$0].parameters } ?? role.parameters }, set: { value in
            if let index = group.preferred.fallbackIndex { role.ordered_fallbacks[index].parameters = value }
            else { role.parameters = value }
        })
    }
    var body: some View {
        VStack(spacing: 0) {
            DesktopContentForm {
                Section(group.id) {
                    LabeledContent("谁在用它", value: group.users)
                    Text(group.parameterScope).font(.caption).foregroundStyle(Yimi.ink2)
                    if rendering {
                        LabeledContent("上下文上限", value: parameters.wrappedValue.context_limit.map(String.init) ?? "由服务商决定")
                        LabeledContent("最大输出", value: parameters.wrappedValue.max_output_tokens.map(String.init) ?? "由服务商决定")
                        LabeledContent("温度", value: parameters.wrappedValue.temperature.map { String($0) } ?? "由服务商决定")
                    } else {
                        LabeledContent("上下文上限") { TextField("由服务商决定", value: parameters.context_limit, format: .number) }
                        LabeledContent("最大输出") { TextField("由服务商决定", value: parameters.max_output_tokens, format: .number) }
                        LabeledContent("温度") { TextField("由服务商决定", value: parameters.temperature, format: .number) }
                    }
                    if group.preferred.fallbackIndex == nil && !["call.voice", "call.qwen"].contains(role.id) {
                        if role.ordered_fallbacks.isEmpty { LabeledContent("备用模型", value: "未设置") }
                        else { Text("备用模型") }
                        ForEach(role.ordered_fallbacks.indices, id: \.self) { index in
                            HStack {
                                Text(role.ordered_fallbacks[index].model_id)
                                Spacer()
                                Button("移除") { role.ordered_fallbacks.remove(at: index) }
                            }
                        }
                        DisclosureGroup("添加备用模型") {
                            if let snapshot = model.snapshot {
                                Picker("服务商", selection: $fallbackProvider) {
                                    Text("请选择").tag("")
                                    ForEach(ModelSettingsPresentation(snapshot: snapshot).providers(for: "text")) { item in
                                        Text(item.display_name).tag(item.id)
                                    }
                                }.onChange(of: fallbackProvider) { _, value in
                                    fallbackModel = ""; fallbackCatalog = nil
                                    if !value.isEmpty { Task {
                                        let catalog = await model.loadCatalog(providerRef: value)
                                        if fallbackProvider == value { fallbackCatalog = catalog }
                                    } }
                                }
                            }
                            if let snapshot = model.snapshot, let catalog = fallbackCatalog, catalog.provider_ref == fallbackProvider,
                               !ModelSettingsPresentation(snapshot: snapshot).models(in: catalog, purpose: ["vision", "auxiliary.vision"].contains(role.id) ? "vision" : "text").isEmpty {
                                Picker("模型", selection: $fallbackModel) {
                                    Text("请选择").tag("")
                                    ForEach(ModelSettingsPresentation(snapshot: snapshot).models(in: catalog, purpose: ["vision", "auxiliary.vision"].contains(role.id) ? "vision" : "text")) { item in Text(item.display_name ?? item.id).tag(item.id) }
                                }
                                Button("添加") {
                                    role.ordered_fallbacks.append(ModelSettingsRoute(provider_ref: fallbackProvider, model_id: fallbackModel))
                                    fallbackModel = ""
                                }.disabled(fallbackModel.isEmpty || model.busy)
                            } else if let provider = model.snapshot?.providers.first(where: { $0.id == fallbackProvider }), fallbackCatalog != nil {
                                Button("暂无模型，配置模型…") { chosenProvider = provider }
                            }
                        }
                    }
                    DisclosureGroup("高级") {
                        Text("额外参数（JSON）")
                        TextEditor(text: $extra).font(.system(.body, design: .monospaced)).frame(minHeight: 100)
                    }
                    if let error { Text(error).foregroundStyle(Yimi.danger) }
                    if let error = model.error { Text(error).foregroundStyle(Yimi.danger) }
                }.disabled(!model.canWrite || model.busy)
            }.formStyle(.grouped)
            HStack {
                Button("取消") { dismiss() }
                Spacer()
                Button("保存") {
                    do {
                        var value = parameters.wrappedValue
                        try value.setExtraBodyJSON(extra)
                        parameters.wrappedValue = value
                        Task { await model.prepareRoutes(roles: [role], summary: "修改模型参数"); if model.review != nil { dismiss() } }
                    } catch { self.error = "额外参数需为 JSON 对象。" }
                }.buttonStyle(.borderedProminent).disabled(!model.canWrite || model.busy)
            }.padding()
        }.frame(width: 560, height: 590).tint(Yimi.klein).foregroundStyle(Yimi.ink).background(Yimi.paper)
            .sheet(item: $chosenProvider) { provider in
                DesktopModelKeyView(model: model, provider: provider) { dismiss() }
            }
    }
}
