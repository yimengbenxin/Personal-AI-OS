import Foundation
import SwiftUI

enum ModelSettingsProviderPreset: String, CaseIterable, Identifiable {
    case openAI = "OpenAI", deepSeek = "DeepSeek", openCode = "OpenCode Go", siliconFlow = "SiliconFlow", dashScope = "阿里云百炼", other = "其他（兼容 OpenAI）"
    var id: String { rawValue }
    func provider(name: String = "", address: String = "") -> ModelSettingsProvider {
        let id: String, url: String
        switch self {
        case .openAI: (id, url) = ("openai-live-paios", "https://api.openai.com/v1")
        case .deepSeek: (id, url) = ("deepseek-paios", "https://api.deepseek.com")
        case .openCode: (id, url) = ("opencode-go-paios", "https://opencode.ai/zen/go/v1")
        case .siliconFlow: (id, url) = ("siliconflow-paios", "https://api.siliconflow.cn/v1")
        case .dashScope: (id, url) = ("dashscope-paios", "https://dashscope.aliyuncs.com/compatible-mode/v1")
        case .other: (id, url) = ("custom-" + UUID().uuidString.lowercased(), address.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        return ModelSettingsProvider(id: id, display_name: self == .other ? name.trimmingCharacters(in: .whitespacesAndNewlines) : rawValue,
            wire_protocol: self == .openAI ? "openai_live" : "chat_completions", base_url: url, credential_ref: id,
            session_affinity: self == .openCode ? "x-opencode-session" : nil)
    }
}

struct ModelSettingsModelUse {
    let role: ModelSettingsRole
    let fallbackIndex: Int?
    var parameters: ModelSettingsParameters {
        fallbackIndex.map { role.ordered_fallbacks[$0].parameters } ?? role.parameters
    }
}

struct ModelSettingsModelGroup: Identifiable {
    let id: String
    var uses: [ModelSettingsModelUse]
    var preferred: ModelSettingsModelUse {
        uses.sorted { priority($0) < priority($1) }.first!
    }
    private func priority(_ use: ModelSettingsModelUse) -> Int {
        let role = use.role
        if role.profile == "owner" && role.id == "brain" { return use.fallbackIndex == nil ? 0 : 3 }
        if role.profile == "owner" && role.id == "delegation" { return use.fallbackIndex == nil ? 1 : 4 }
        return role.profile == "owner" ? 2 : 5
    }
    var parameterScope: String {
        let use = preferred
        let name: String
        switch use.role.id {
        case "brain": name = "主脑"
        case "delegation": name = "子代理"
        default: name = use.role.id.hasPrefix("call.") ? "通话" : "一项后台工作"
        }
        return "以下参数仅用于" + name + (use.fallbackIndex == nil ? "" : "的备用模型")
    }
    var users: String {
        let ids = Set(uses.map { $0.role.id })
        var names: [String] = []
        if ids.contains("brain") { names.append("主脑") }
        if ids.contains("delegation") { names.append("子代理") }
        if ids.contains(where: { $0.hasPrefix("call.") }) { names.append("通话") }
        let background = ids.filter { $0 != "brain" && $0 != "delegation" && !$0.hasPrefix("call.") }.count
        if background > 0 { names.append("后台 \(background) 项") }
        return names.joined(separator: "、")
    }
}

struct ModelSettingsPresentation {
    let snapshot: ModelSettingsSnapshot
    var providers: [ModelSettingsProvider] {
        snapshot.providers.filter { !isInternal($0) }
    }
    private func isInternal(_ provider: ModelSettingsProvider) -> Bool {
        provider.wire_protocol == "local_onnx" || provider.id.hasPrefix("executor-") ||
        provider.id.hasPrefix("migration-") || provider.id.hasPrefix("candidate-")
    }
    func aliases(of provider: ModelSettingsProvider) -> [ModelSettingsProvider] {
        return snapshot.providers.filter { item in
            item.id != provider.id && item.wire_protocol != "local_onnx" && isInternal(item) &&
            ((provider.credential_ref != nil && item.credential_ref == provider.credential_ref) ||
             item.base_url.trimmingCharacters(in: CharacterSet(charactersIn: "/")) == provider.base_url.trimmingCharacters(in: CharacterSet(charactersIn: "/")))
        }
    }
    func credentialStatus(_ provider: ModelSettingsProvider) -> String {
        guard let ref = provider.credential_ref,
              let credential = snapshot.credentials.first(where: { $0.credential_ref == ref }) else { return "未连接" }
        if credential.test_status == "key_reentry_required" { return "请重新填写密钥" }
        guard credential.configured else { return "未连接" }
        guard credential.test_status != nil, credential.test_status != "untested" else { return "已保存，未验证" }
        let status = credential.test_status == "passed" ? "已连接" : "连接失败"
        return credential.last4.map { status + " · 尾号 " + $0 } ?? status
    }
    func probe(for provider: ModelSettingsProvider, catalog: ModelSettingsCatalog? = nil,
               customModel: String = "", customVoice: String = "") -> ModelSettingsRoute? {
        let items = catalog?.provider_ref == provider.id ? catalog?.models ?? [] : []
        guard let model = customModel.isEmpty ? items.first?.id : customModel else { return nil }
        let role = snapshot.roles.first { resolved($0).provider_ref == provider.id }
        var parameters = role?.parameters ?? .init()
        if ["openai_live", "dashscope_realtime"].contains(provider.wire_protocol) {
            let voice = customVoice.isEmpty ? (items.first { $0.id == model }?.voices?.first ?? parameters.voice) : customVoice
            parameters = .init(voice: voice)
            if parameters.voice == nil { return nil }
        }
        return ModelSettingsRoute(provider_ref: provider.id, model_id: model, parameters: parameters)
    }
    func role(_ id: String) -> ModelSettingsRole? {
        snapshot.roles.first { $0.profile == "owner" && $0.id == id }
    }
    func resolved(_ role: ModelSettingsRole) -> ModelSettingsRole {
        var route = role
        while let parent = route.inherit_from,
              let inherited = snapshot.roles.first(where: { $0.profile == route.profile && $0.id == parent }) {
            route = inherited
        }
        return route
    }
    func routeName(_ role: ModelSettingsRole) -> String {
        let route = resolved(role)
        let provider = snapshot.providers.first { $0.id == route.provider_ref }?.display_name
        return [provider, route.model_id].compactMap { $0 }.joined(separator: " · ")
    }
    func advancedRouteName(_ role: ModelSettingsRole) -> String {
        if role.disabled == true { return "未启用" }
        return role.inherit_from == "brain" ? "跟主脑" : routeName(role)
    }
    var callRole: ModelSettingsRole? {
        if let voice = role("call.voice"), voice.disabled != true { return voice }
        guard let qwen = role("call.qwen"), qwen.disabled != true else { return nil }
        return qwen
    }
    func callRole(for provider: ModelSettingsProvider) -> ModelSettingsRole {
        if provider.wire_protocol == "openai_live" { return role("call.voice") ?? .optionalCallVoice }
        return role("call.qwen") ?? .init(id: "call.qwen", profile: "owner", disabled: true, activation_boundary: "brain_idle")
    }
    func providers(for purpose: String) -> [ModelSettingsProvider] {
        let protocols = purpose == "realtime_voice" ? ["openai_live", "dashscope_realtime"] :
            ["chat_completions", "codex_responses", "anthropic_messages"]
        return snapshot.providers.filter { protocols.contains($0.wire_protocol) }
    }
    func models(in catalog: ModelSettingsCatalog?, purpose: String) -> [ModelSettingsCatalogItem] {
        (catalog?.models ?? []).filter { $0.purpose == purpose || (purpose == "text" && ($0.purpose == nil || $0.purpose == "vision")) }
    }
    func routeChanges(_ role: ModelSettingsRole, provider: ModelSettingsProvider,
                      item: ModelSettingsCatalogItem, option: String) -> [ModelSettingsRole] {
        if ["call.voice", "call.qwen"].contains(role.id) {
            let live = provider.wire_protocol == "openai_live"
            var call = callRole(for: provider)
            call.disabled = false; call.provider_ref = provider.id; call.model_id = item.id
            call.parameters = .init(voice: option)
            if !live, var previous = self.role("call.voice"), previous.disabled != true {
                previous.disabled = true
                return [call, previous]
            }
            return [call]
        }
        var next = role
        if let previous = snapshot.providers.first(where: { $0.id == resolved(role).provider_ref }),
           previous.wire_protocol != provider.wire_protocol { next.parameters.extra_body = nil }
        next.provider_ref = provider.id; next.model_id = item.id; next.inherit_from = nil; next.disabled = false
        next.parameters.selectReasoning(option, thinkingToggle: item.thinking_toggle == true)
        return [next]
    }
    var advancedRoles: [ModelSettingsRole] {
        snapshot.roles.filter { role in
            role.editable && role.profile == "owner" &&
            !["brain", "main", "delegation", "call.voice", "call.qwen", "vision", "auxiliary.vision"].contains(role.id) &&
            !role.isClientStartupModel && !role.id.hasPrefix("voice.") && !["reply.tts", "visual.embedding"].contains(role.id) &&
            (role.inherit_from != nil || (role.disabled == true && role.provider_ref == nil) ||
             providers(for: "text").contains { $0.id == role.provider_ref })
        }
    }
    func models(for provider: ModelSettingsProvider) -> [ModelSettingsModelGroup] {
        let refs = Set(([provider] + aliases(of: provider)).map(\.id))
        var groups: [String: [ModelSettingsModelUse]] = [:]
        for role in snapshot.roles where role.disabled != true {
            let route = resolved(role)
            if let ref = route.provider_ref, refs.contains(ref), let model = route.model_id {
                groups[model, default: []].append(.init(role: role, fallbackIndex: nil))
            }
            for (index, fallback) in role.ordered_fallbacks.enumerated() where refs.contains(fallback.provider_ref) {
                groups[fallback.model_id, default: []].append(.init(role: role, fallbackIndex: index))
            }
        }
        return groups.keys.sorted().map { ModelSettingsModelGroup(id: $0, uses: groups[$0]!) }
    }
}

struct ModelSettingsRoutePicker: View {
    @ObservedObject var model: AssistantModelSettingsModel
    let role: ModelSettingsRole
    let configureProvider: (ModelSettingsProvider) -> Void
    @State private var providerID: String
    @State private var modelID: String
    @State private var option: String
    @State private var catalog: ModelSettingsCatalog?

    init(model: AssistantModelSettingsModel, role: ModelSettingsRole,
         configureProvider: @escaping (ModelSettingsProvider) -> Void) {
        self.model = model; self.role = role; self.configureProvider = configureProvider
        _providerID = State(initialValue: role.inherit_from == "brain" ? "#brain" : role.provider_ref ?? "")
        _modelID = State(initialValue: role.model_id ?? "")
        _option = State(initialValue: ["call.voice", "call.qwen"].contains(role.id) ? role.parameters.voice ?? "" : role.parameters.reasoningSelection)
    }

    private var purpose: String { ["call.voice", "call.qwen"].contains(role.id) ? "realtime_voice" : "text" }
    private var identity: String { purpose == "realtime_voice" ? "call" : role.id }
    private var catalogProviderID: String {
        guard providerID == "#brain", let snapshot = model.snapshot else { return providerID }
        let display = ModelSettingsPresentation(snapshot: snapshot)
        return display.role("brain").flatMap { display.resolved($0).provider_ref } ?? ""
    }
    var body: some View {
        Group {
        if let snapshot = model.snapshot {
            let display = ModelSettingsPresentation(snapshot: snapshot)
            let provider = snapshot.providers.first { $0.id == providerID }
            let items = display.models(in: catalog, purpose: purpose)
            let selected = items.first { $0.id == modelID }
            if purpose == "realtime_voice", let group = snapshot.groups["brain"], group.effective != group.desired,
               let current = snapshot.call {
                Text("当前生效：" + current.provider_name + " · " + current.model_id + " · " + current.voice).font(.caption)
            }
            Picker("服务商", selection: Binding(get: { providerID }, set: { value in
                guard value != providerID else { return }
                providerID = value; catalog = nil; modelID = ""; option = ""
                if value == "#brain" {
                    var next = role
                    next.inherit_from = "brain"; next.provider_ref = nil; next.model_id = nil; next.disabled = false
                    Task {
                        await model.prepareRoutes(roles: [next], summary: role.displayName + "：跟随主脑")
                        if model.review == nil { reset(role) }
                    }
                }
            })) {
                if role.id != "brain" && purpose == "text" { Text("跟随主脑").tag("#brain") }
                Text("请选择").tag("")
                ForEach(display.providers(for: purpose)) { Text($0.display_name).tag($0.id) }
            }
            .accessibilityIdentifier("modelSettings.route." + identity + ".provider")
            if providerID != "#brain" {
                Picker("模型", selection: Binding(get: { modelID }, set: { value in
                    guard value != modelID else { return }
                    modelID = value; option = ""
                    if let item = items.first(where: { $0.id == value }), purpose == "text",
                       (item.reasoning_efforts ?? []).isEmpty, item.thinking_toggle != true {
                        submit(display, provider: provider, item: item)
                    }
                })) {
                    Text("请选择").tag("")
                    ForEach(items) { Text($0.display_name ?? $0.id).tag($0.id) }
                }
                .accessibilityIdentifier("modelSettings.route." + identity + ".model")
                .disabled(provider == nil || catalog == nil)
                if purpose == "text" {
                    Picker("推理强度", selection: Binding(get: { option }, set: { value in
                        guard value != option else { return }
                        option = value
                        if let selected { submit(display, provider: provider, item: selected) }
                    })) {
                        Text("由服务商决定").tag("")
                        if selected?.thinking_toggle == true { Text("关").tag("off") }
                        ForEach(selected?.reasoning_efforts ?? [], id: \.self) { value in
                            Text(ModelSettingsParameters.reasoningTitle(value)).tag(value)
                        }
                    }
                    .accessibilityIdentifier("modelSettings.route." + identity + ".option")
                    .disabled(selected == nil)
                } else if let voices = selected?.voices, !voices.isEmpty {
                    Picker("声音", selection: Binding(get: { option }, set: { value in
                        guard value != option else { return }
                        option = value
                        if !value.isEmpty, let selected { submit(display, provider: provider, item: selected) }
                    })) {
                        Text("请选择").tag("")
                        ForEach(voices, id: \.self) { Text($0).tag($0) }
                    }
                    .accessibilityIdentifier("modelSettings.route.call.option")
                } else {
                    HStack {
                        TextField("声音名称", text: $option)
                            .accessibilityIdentifier("modelSettings.route.call.option")
                        Button("保存声音") { if let selected { submit(display, provider: provider, item: selected) } }
                            .disabled(selected == nil || option.isEmpty)
                    }
                }
                if let provider, let catalog, catalog.provider_ref == provider.id, items.isEmpty {
                    Button("暂无模型，配置模型…") { configureProvider(provider) }
                } else if let provider, !display.providers.contains(where: { $0.id == provider.id }) {
                    Button("配置模型…") { configureProvider(provider) }
                }
                if let selected, purpose == "text", modelID != role.model_id || providerID != role.provider_ref {
                    Button("检查更改") { submit(display, provider: provider, item: selected) }
                        .accessibilityIdentifier("modelSettings.route." + identity + ".prepare")
                }
            } else if let brain = display.role("brain") {
                let root = display.resolved(brain)
                let inheritedModel = items.first { $0.id == root.model_id }
                Picker("模型", selection: .constant(root.model_id ?? "")) {
                    Text(root.model_id ?? "未设置").tag(root.model_id ?? "")
                }.disabled(true)
                Picker("推理强度", selection: Binding(get: { option }, set: { value in
                    guard value != option else { return }
                    option = value
                    var next = role
                    next.parameters.selectReasoning(value, thinkingToggle: inheritedModel?.thinking_toggle == true)
                    Task {
                        let strength = value.isEmpty ? "由服务商决定" : value == "off" ? "关" : ModelSettingsParameters.reasoningTitle(value)
                        await model.prepareRoutes(roles: [next], summary: role.displayName + "：跟随主脑 · 强度 " + strength)
                        if model.review == nil { reset(role) }
                    }
                })) {
                    Text("由服务商决定").tag("")
                    if inheritedModel?.thinking_toggle == true { Text("关").tag("off") }
                    ForEach(inheritedModel?.reasoning_efforts ?? [], id: \.self) { value in
                        Text(ModelSettingsParameters.reasoningTitle(value)).tag(value)
                    }
                }.disabled(inheritedModel == nil || role.inherit_from != "brain")
                if let provider = snapshot.providers.first(where: { $0.id == root.provider_ref }), catalog != nil, inheritedModel == nil {
                    Button("暂无模型，配置模型…") { configureProvider(provider) }
                }
            }
        }
        }
        .disabled(!model.canWrite)
        .task(id: providerID + "/" + catalogProviderID + "/\(model.snapshot?.revision ?? 0)" + (model.authorized ? "-authorized" : "-read-only")) {
            guard model.authorized, !catalogProviderID.isEmpty else { return }
            let requested = catalogProviderID
            catalog = nil
            let result = await model.loadCatalog(providerRef: requested)
            if !Task.isCancelled, catalogProviderID == requested { catalog = result }
        }
        .onChange(of: model.review != nil) { _, showing in
            if !showing { reset(role) }
        }
        .onChange(of: role) { _, value in if model.review == nil { reset(value) } }
    }

    private func reset(_ value: ModelSettingsRole) {
        providerID = value.inherit_from == "brain" ? "#brain" : value.provider_ref ?? ""
        modelID = value.model_id ?? ""
        option = purpose == "text" ? value.parameters.reasoningSelection : value.parameters.voice ?? ""
    }
    private func submit(_ display: ModelSettingsPresentation, provider: ModelSettingsProvider?, item: ModelSettingsCatalogItem) {
        guard let provider else { return }
        let changes = display.routeChanges(role, provider: provider, item: item, option: option)
        guard !changes.isEmpty else { model.reportError(ModelSettingsError.server("MODEL_SETTINGS_VOICE_ROLE_INVALID")); return }
        let suffix = purpose == "text" ? "强度 " + (option.isEmpty ? "由服务商决定" : option == "off" ? "关" : ModelSettingsParameters.reasoningTitle(option)) : "声音 " + option
        let summary = role.displayName + "：" + provider.display_name + " · " + item.id + " · " + suffix
        Task {
            await model.prepareRoutes(roles: changes, summary: summary)
            if model.review == nil { reset(role) }
        }
    }
}

struct ModelSettingsReviewDetails: View {
    let review: ModelSettingsReview
    var body: some View {
        DisclosureGroup("查看完整更改") {
            ForEach(review.changes) { change in
                Text(change.title).font(.headline)
                Text("更改前：\n" + change.before).textSelection(.enabled)
                Text("更改后：\n" + change.after).textSelection(.enabled)
            }
            if ["pause", "authorize_mac"].contains(review.draft.action) {
                Text(review.payloadText).textSelection(.enabled)
            }
        }
    }
}

struct ModelSettingsProviderModels: View {
    @ObservedObject var model: AssistantModelSettingsModel
    let provider: ModelSettingsProvider
    let saved: () -> Void
    @State private var models: [ModelSettingsConfiguredModel]
    @State private var testVoice = ""

    init(model: AssistantModelSettingsModel, provider: ModelSettingsProvider, saved: @escaping () -> Void) {
        self.model = model; self.provider = provider; self.saved = saved
        _models = State(initialValue: provider.models ?? [])
    }

    var body: some View {
        Section("模型") {
            ForEach(models.indices, id: \.self) { index in
                DisclosureGroup(models[index].id.isEmpty ? "新模型" : models[index].id) {
                    TextField("模型 ID", text: Binding(get: { models[index].id }, set: { models[index].id = $0 }))
                    TextField("显示名称", text: Binding(get: { models[index].display_name ?? "" }, set: { models[index].display_name = $0.isEmpty ? nil : $0 }))
                    Picker("用途", selection: Binding(get: { models[index].purpose }, set: { value in
                        models[index].purpose = value
                        if value != "realtime_voice" { models[index].dialect = nil; models[index].transcription_model = nil }
                    })) {
                        Text("文字").tag("text"); Text("实时语音").tag("realtime_voice"); Text("看图").tag("vision")
                    }
                    Text("推理强度")
                    ForEach(ModelSettingsReasoningEffort.allCases, id: \.self) { effort in
                        Toggle(ModelSettingsParameters.reasoningTitle(effort.rawValue), isOn: Binding(
                            get: { models[index].reasoning_efforts?.contains(effort.rawValue) == true },
                            set: { enabled in
                                var values = models[index].reasoning_efforts ?? []
                                values.removeAll { $0 == effort.rawValue }
                                if enabled { values.append(effort.rawValue) }
                                models[index].reasoning_efforts = values.isEmpty ? nil : values
                            }))
                    }
                    Toggle("可关闭思考", isOn: Binding(get: { models[index].thinking_toggle == true }, set: { models[index].thinking_toggle = $0 }))
                    TextField("声音名称，用逗号分隔", text: Binding(
                        get: { models[index].voices?.joined(separator: ",") ?? "" },
                        set: { models[index].voices = $0.components(separatedBy: ",") }))
                    if provider.wire_protocol == "dashscope_realtime", models[index].purpose == "realtime_voice" {
                        TextField("方言（必填）", text: Binding(
                            get: { models[index].dialect ?? "" },
                            set: { models[index].dialect = $0.isEmpty ? nil : $0 }))
                        TextField("转写模型（按方言需要）", text: Binding(
                            get: { models[index].transcription_model ?? "" },
                            set: { models[index].transcription_model = $0.isEmpty ? nil : $0 }))
                    }
                    if models[index].purpose == "realtime_voice", models[index].voices?.filter({ !$0.isEmpty }).isEmpty != false {
                        TextField("测试声音", text: $testVoice)
                    }
                    if !["vidu_component", "breeze_tts"].contains(provider.wire_protocol) {
                        Button("测试连接") { test(models[index]) }.disabled(models[index].id.isEmpty || !model.canWrite)
                    }
                    Button("移除模型") { models.remove(at: index) }
                }
            }
            Button("添加模型") { models.append(.init(id: "", purpose: "text")) }
            Button("保存模型") {
                var next = provider
                next.models = normalizedModels
                Task { await model.prepareRoutes(providers: [next], summary: "服务商：" + provider.display_name + " · 模型清单"); if model.review != nil { saved() } }
            }.disabled(!model.canWrite || models.contains { $0.id.isEmpty })
            if let result = model.testResult, let tested = model.testedRole, tested.provider_ref == provider.id {
                Text(tested.model_id ?? "").font(.caption); Text(result)
            }
        }.disabled(!model.canWrite)
    }

    private var normalizedModels: [ModelSettingsConfiguredModel] {
        models.map { item in
            var item = item
            item.voices = item.voices?.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
            if item.voices?.isEmpty == true { item.voices = nil }
            return item
        }
    }
    private func test(_ item: ModelSettingsConfiguredModel) {
        guard let snapshot = model.snapshot else { return }
        let display = ModelSettingsPresentation(snapshot: snapshot)
        let call = item.purpose == "realtime_voice"
        let textProtocol = display.providers(for: "text").contains { $0.id == provider.id }
        let role: ModelSettingsRole?
        if call { role = display.callRole(for: provider) }
        else if textProtocol {
            let id = item.purpose == "vision" ? "auxiliary.vision" : "settings_probe"
            role = display.role(id) ?? .init(id: id, profile: "owner", activation_boundary: "brain_idle")
        }
        else { role = snapshot.roles.first { display.resolved($0).provider_ref == provider.id } }
        guard var role else { model.reportError(ModelSettingsError.server("MODEL_SETTINGS_ROLE_UNAVAILABLE")); return }
        role.provider_ref = provider.id; role.model_id = item.id; role.inherit_from = nil; role.disabled = false
        role.ordered_fallbacks = []
        if call {
            let voice = item.voices?.first(where: { !$0.isEmpty }) ?? (testVoice.isEmpty ? role.parameters.voice : testVoice)
            role.parameters = .init(voice: voice)
        } else if textProtocol { role.parameters = .init() }
        var candidate = provider; candidate.models = normalizedModels
        Task { await model.testConnection(role: role, providers: [candidate]) }
    }
}

extension ModelSettingsParameters {
    var reasoningSelection: String {
        thinking?.enabled == false ? "off" : reasoning_effort ?? ""
    }
    mutating func selectReasoning(_ selection: String, thinkingToggle: Bool = true) {
        if selection == "" { thinking = nil; reasoning_effort = nil; return }
        thinking = thinkingToggle ? ModelSettingsThinking(enabled: selection != "off", budget: thinking?.budget) : nil
        reasoning_effort = selection == "off" ? nil : selection
    }
}
