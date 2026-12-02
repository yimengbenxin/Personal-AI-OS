import SwiftUI

struct YimiModelProviderView: View {
    @ObservedObject var model: AssistantModelSettingsModel
    let provider: ModelSettingsProvider?
    @State private var key = ""
    @State private var preset: ModelSettingsProviderPreset = .openAI
    @State private var name = ""
    @State private var address = ""
    @State private var modelID = ""
    @State private var voice = ""
    @State private var catalog: ModelSettingsCatalog?
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        Form {
            if let snapshot = model.snapshot {
                let display = ModelSettingsPresentation(snapshot: snapshot)
                let selected = provider ?? preset.provider(name: name, address: address)
                Section("密钥") {
                    if let provider { Text(display.credentialStatus(provider)).foregroundStyle(Yimi.ink2) }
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
                            TextField("服务地址", text: $address).textInputAutocapitalization(.never).autocorrectionDisabled()
                        }
                    }
                    TextField("验证模型（留空使用目录首项）", text: $modelID).textInputAutocapitalization(.never).autocorrectionDisabled()
                    if ["openai_live", "dashscope_realtime"].contains(selected.wire_protocol) {
                        TextField("验证声音（留空使用目录首项）", text: $voice).textInputAutocapitalization(.never).autocorrectionDisabled()
                    }
                    SecureField("粘贴密钥", text: $key).textInputAutocapitalization(.never).autocorrectionDisabled()
                        .accessibilityIdentifier("modelSettings.key.input")
                    Button("验证并保存") {
                        guard let probe = display.probe(for: selected, catalog: catalog, customModel: modelID, customVoice: voice) else { return }
                        let submission = model.prepareKey(provider: selected, key: &key, probe: probe, adding: provider == nil)
                        Task { await submission?.value; if model.review != nil { dismiss() } }
                    }.disabled(key.isEmpty || !model.canWrite || display.probe(for: selected, catalog: catalog, customModel: modelID, customVoice: voice) == nil ||
                        (provider == nil && preset == .other && (name.isEmpty || address.isEmpty)))
                        .accessibilityIdentifier("modelSettings.key.prepare")
                }
                if let provider { ModelSettingsProviderModels(model: model, provider: provider) { dismiss() } }
            }
            if let error = model.error { Section { Text(error).foregroundStyle(Yimi.danger) } }
        }.navigationTitle(provider?.display_name ?? "添加服务商").tint(Yimi.klein)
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
