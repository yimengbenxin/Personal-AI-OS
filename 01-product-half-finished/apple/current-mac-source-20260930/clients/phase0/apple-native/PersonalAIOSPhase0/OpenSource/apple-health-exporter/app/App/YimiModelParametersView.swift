import SwiftUI

struct YimiModelDetailView: View {
    @ObservedObject var model: AssistantModelSettingsModel
    let group: ModelSettingsModelGroup
    let configureProvider: (ModelSettingsProvider) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var role: ModelSettingsRole
    @State private var extra: String
    @State private var fallbackProvider = ""
    @State private var fallbackModel = ""
    @State private var fallbackCatalog: ModelSettingsCatalog?
    @State private var error: String?

    init(model: AssistantModelSettingsModel, group: ModelSettingsModelGroup, configureProvider: @escaping (ModelSettingsProvider) -> Void) {
        self.model = model; self.group = group; self.configureProvider = configureProvider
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
        Form {
            Section {
                LabeledContent("谁在用它", value: group.users)
                    Text(group.parameterScope).font(.caption).foregroundStyle(Yimi.ink2)
                LabeledContent("上下文上限") { TextField("由服务商决定", value: parameters.context_limit, format: .number).keyboardType(.numberPad) }
                LabeledContent("最大输出") { TextField("由服务商决定", value: parameters.max_output_tokens, format: .number).keyboardType(.numberPad) }
                LabeledContent("温度") { TextField("由服务商决定", value: parameters.temperature, format: .number).keyboardType(.decimalPad) }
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
                            Button("暂无模型，配置模型…") { configureProvider(provider) }
                        }
                    }
                }
                DisclosureGroup("高级") {
                    Text("额外参数（JSON）")
                    TextEditor(text: $extra).font(.system(.body, design: .monospaced)).frame(minHeight: 120)
                        .textInputAutocapitalization(.never).autocorrectionDisabled()
                }
                if let error { Text(error).foregroundStyle(Yimi.danger) }
                if let error = model.error { Text(error).foregroundStyle(Yimi.danger) }
                Button("保存") {
                    do {
                        var value = parameters.wrappedValue
                        try value.setExtraBodyJSON(extra)
                        parameters.wrappedValue = value
                        Task { await model.prepareRoutes(roles: [role], summary: "修改模型参数"); if model.review != nil { dismiss() } }
                    } catch { self.error = "额外参数需为 JSON 对象。" }
                }.disabled(!model.canWrite || model.busy)
            }
        }.navigationTitle(group.id).tint(Yimi.klein)
    }
}
