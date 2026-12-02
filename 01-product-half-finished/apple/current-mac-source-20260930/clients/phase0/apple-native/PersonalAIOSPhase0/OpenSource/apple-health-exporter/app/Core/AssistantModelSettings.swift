import Foundation

struct ModelSettingsThinking: Codable, Equatable, Sendable {
    var enabled: Bool
    var budget: Int? = nil
}
enum ModelSettingsReasoningEffort: String, CaseIterable {
    case none, minimal, low, medium, high, xhigh, max
}
struct ModelSettingsConfiguredModel: Codable, Equatable, Identifiable, Sendable {
    var id: String
    var display_name: String? = nil
    var purpose: String
    var reasoning_efforts: [String]? = nil
    var thinking_toggle: Bool? = nil
    var voices: [String]? = nil
    var dialect: String? = nil
    var transcription_model: String? = nil
}
struct ModelSettingsParameters: Codable, Equatable, Sendable {
    var voice: String? = nil
    var thinking: ModelSettingsThinking? = nil
    var max_output_tokens: Int? = nil
    var temperature: Double? = nil
    var context_limit: Int? = nil
    var dimensions: Int? = nil
    var reasoning_effort: String? = nil
    var extra_body: [String: AssistantModelSettingsWire.Value]? = nil
    mutating func setExtraBodyJSON(_ value: String) throws {
        let text = value.trimmingCharacters(in: .whitespacesAndNewlines)
        extra_body = text.isEmpty ? nil : try JSONDecoder().decode(
            [String: AssistantModelSettingsWire.Value].self, from: Data(text.utf8))
    }
    static func reasoningTitle(_ value: String) -> String {
        ["none": "无", "minimal": "最少", "low": "低", "medium": "中", "high": "高", "xhigh": "极高", "max": "最高"][value] ?? value
    }
}
struct ModelSettingsProvider: Codable, Equatable, Identifiable, Sendable {
    var id: String
    var display_name: String
    var wire_protocol: String
    var base_url: String
    var credential_ref: String?
    var egress_proxy: String? = nil
    var region: String? = nil
    var catalog_capability: String? = nil
    var usage_capability: String? = nil
    var session_affinity: String? = nil
    var models: [ModelSettingsConfiguredModel]? = nil

    func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encode(id, forKey: .id)
        try values.encode(display_name, forKey: .display_name)
        try values.encode(wire_protocol, forKey: .wire_protocol)
        try values.encode(base_url, forKey: .base_url)
        try values.encode(credential_ref, forKey: .credential_ref)
        try values.encodeIfPresent(egress_proxy, forKey: .egress_proxy)
        try values.encodeIfPresent(region, forKey: .region)
        try values.encodeIfPresent(catalog_capability, forKey: .catalog_capability)
        try values.encodeIfPresent(usage_capability, forKey: .usage_capability)
        try values.encodeIfPresent(session_affinity, forKey: .session_affinity)
        try values.encodeIfPresent(models, forKey: .models)
    }
}
struct ModelSettingsRoute: Codable, Equatable, Sendable {
    var provider_ref: String
    var model_id: String
    var parameters: ModelSettingsParameters = .init()
}
struct ModelSettingsRole: Codable, Equatable, Sendable {
    var id: String
    var profile: String
    var provider_ref: String? = nil
    var model_id: String? = nil
    var parameters: ModelSettingsParameters = .init()
    var ordered_fallbacks: [ModelSettingsRoute] = []
    var inherit_from: String? = nil
    var disabled: Bool? = nil
    var read_only: Bool? = nil
    var activation_boundary: String
    static var optionalCallVoice: Self {
        Self(id: "call.voice", profile: "owner", disabled: true, activation_boundary: "brain_idle")
    }
    var isCallVoice: Bool { profile == "owner" && id == "call.voice" }
    var key: String { profile + "/" + id }
    func resolvedModelID(in roles: [ModelSettingsRole]) -> String? {
        var current = self
        while let parent = current.inherit_from,
              let inherited = roles.first(where: { $0.profile == current.profile && $0.id == parent }) {
            current = inherited
        }
        return current.model_id
    }
    var editable: Bool { read_only != true && activation_boundary != "read_only" && profile != "local" }
    var isClientStartupModel: Bool { activation_boundary == "client_restart" }
    var isInstalledOCR: Bool { profile == "executor" && ["executor.ocr.det", "executor.ocr.cls", "executor.ocr.rec"].contains(id) }
    var isInstalledArtifactModel: Bool { isClientStartupModel || isInstalledOCR }
    var activationDescription: String {
        activation_boundary == "client_restart" ? "已保存的启动快照；客户端初始化或重连读取，此页不确认设备已加载" : activation_boundary
    }
    var isDaily: Bool { editable && profile == "owner" && ["brain", "main", "vision", "delegation"].contains(id) }
    var routeDescription: String {
        let provider = provider_ref ?? "继承"
        let model = model_id ?? inherit_from ?? "已停用"
        return [key, provider, model].joined(separator: " · ")
    }
    var displayName: String {
        switch id {
        case "client.apple.wakeword": "iPhone 本地唤醒模型"
        case "client.glasses.wakeword": "眼镜本地唤醒模型"
        case "executor.ocr.det": "执行手机 OCR 文本检测"
        case "executor.ocr.cls": "执行手机 OCR 方向分类"
        case "executor.ocr.rec": "执行手机 OCR 文字识别"
        case "brain", "main": "主脑"
        case "vision": "看图与文字识别"
        case "delegation": "子代理"
        case "compression": "上下文压缩"
        case "build": "构建"
        case "call.voice", "call.qwen": "通话"
        default: id
        }
    }
}
struct ModelSettingsCredential: Codable, Equatable, Sendable {
    var credential_ref: String
    var version: Int
    var configured: Bool
    var last4: String?
    var updated_at: String?
    var test_status: String?
    var tested_at: String? = nil
}
struct ModelSettingsCall: Codable, Equatable, Sendable {
    var provider_ref: String
    var provider_name: String
    var model_id: String
    var voice: String
}
struct ModelSettingsGroup: Codable, Equatable, Sendable {
    var desired: Int
    var effective: Int
    var status: String
    var error: String?
    var failureText: String? {
        guard let error else { return nil }
        return error == "MODEL_SETTINGS_QUARANTINED" ? "设置已隔离，请检查存储审计后重新配置" : "应用失败，仍用原设置：" + error
    }
}
struct ModelSettingsUsage: Codable, Equatable, Sendable {
    var local_date: String
    var attempts: Int
    var known_cny: Double
    var estimated_cny: Double
    var unknown_attempts: Int
    var foreign_currency_attempts: Int
    var subscription_remaining: String
    var threshold_cny: Double
    var owner_reserve_cny: Double
    var pause_on_limit: Bool
    var paused: Bool
    var resumed_local_date: String?
}
struct ModelSettingsIntegrity: Codable, Equatable, Sendable {
    struct Object: Codable, Equatable, Identifiable, Sendable {
        var kind: String
        var object_id: String
        var revision: Int?
        var code: String
        var paths: String
        var id: String { kind + "/" + object_id }
    }
    var status: String
    var blocked: Bool
    var object_count: Int
    var objects: [Object]
    var notice: String {
        blocked ? "设置已隔离，请检查存储审计后重新配置" : "部分存储记录已隔离，请检查存储审计"
    }
}
struct ModelSettingsSnapshot: Codable, Equatable, Sendable {
    var environment_id: String
    var revision: Int
    var desired: Int
    var groups: [String: ModelSettingsGroup]
    var providers: [ModelSettingsProvider] = []
    var roles: [ModelSettingsRole] = []
    var credentials: [ModelSettingsCredential] = []
    var usage: ModelSettingsUsage? = nil
    var integrity: ModelSettingsIntegrity? = nil
    var call: ModelSettingsCall? = nil
    var activationText: String {
        if let group = groups.values.first(where: { $0.error == "MODEL_SETTINGS_QUARANTINED" }) { return group.failureText! }
        if groups.values.contains(where: { $0.status == "failed" }) { return "应用失败，仍用原设置" }
        if groups.values.contains(where: { $0.effective != $0.desired || $0.status != "effective" }) {
            return "已保存，当前任务结束后生效"
        }
        return roles.contains(where: { $0.activation_boundary == "client_restart" }) ? "服务端已生效；客户端模型按启动快照读取" : "已生效"
    }
}
struct ModelSettingsDraft: Decodable, Equatable, Sendable {
    var draft_id: String
    var action: String
    var expected_revision: Int
    var change_sha256: String
    var expires_at_ms: Double
    var principal_id: String
    var preview: Preview? = nil
    struct Preview: Decodable, Equatable, Sendable {
        var change_summary: String?
        var key: Key?
        struct Key: Decodable, Equatable, Sendable {
            var credential_ref: String
            var configured: Bool
            var last4: String
        }
    }
}
struct ModelSettingsDifference: Identifiable, Equatable, Sendable {
    var id: String
    var title: String
    var before: String
    var after: String
}
struct ModelSettingsReview: Sendable {
    var draft: ModelSettingsDraft
    var before: ModelSettingsSnapshot
    var after: ModelSettingsSnapshot
    var changes: [ModelSettingsDifference]
    var payloadText: String
    var pageCount: Int
    var nonce: String
    var binding: CentralTransportBinding

    var summary: String {
        if draft.action == "commit" {
            if let role = after.roles.first(where: { new in
                guard new.disabled != true else { return false }
                guard let old = before.roles.first(where: { $0.key == new.key }) else { return true }
                return old.provider_ref != new.provider_ref || old.model_id != new.model_id || old.inherit_from != new.inherit_from ||
                    old.parameters.reasoning_effort != new.parameters.reasoning_effort || old.parameters.thinking != new.parameters.thinking ||
                    old.parameters.voice != new.parameters.voice
            }) {
                let display = ModelSettingsPresentation(snapshot: after)
                if role.inherit_from == "brain" { return role.displayName + "：跟随主脑 · 强度 " + strength(role) }
                let option = ["call.voice", "call.qwen"].contains(role.id) ? "声音 " + (role.parameters.voice ?? "未设置") : "强度 " + strength(role)
                let previous = before.roles.first { $0.key == role.key }?.model_id
                let change = previous.flatMap { $0 == role.model_id ? nil : "（原：" + $0 + "）" } ?? ""
                return role.displayName + "：" + display.routeName(role) + " · " + option + change
            }
            if let provider = after.providers.first(where: { new in
                before.providers.first(where: { $0.id == new.id })?.models != new.models
            }) {
                let names = provider.models?.map(\.id).joined(separator: "、") ?? ""
                return "服务商：" + provider.display_name + " · 模型 " + (names.isEmpty ? "无" : names)
            }
        }
        switch draft.action {
        case "resume": return "恢复今天的付费工作"
        case "pause": return "更改用量设置"
        case "authorize_mac": return "授权这台 Mac 修改模型设置"
        case "set_key":
            let ref = draft.preview?.key?.credential_ref
            let old = before.providers.first { $0.credential_ref == ref }
            let name = old?.display_name ?? after.providers.first { $0.credential_ref == ref }?.display_name ?? "服务商"
            let change = old == nil ? "添加\(name)并保存密钥" : "更换\(name)的密钥"
            let prior = ModelSettingsPresentation(snapshot: before).callRole
            if let current = ModelSettingsPresentation(snapshot: after).callRole, current != prior {
                return change + "；通话模型：" + (current.model_id ?? "未设置")
            }
            return change
        default: break
        }
        var parts: [String] = []
        for new in after.roles {
            guard let old = before.roles.first(where: { $0.key == new.key }), old != new else { continue }
            let name: String
            switch new.id {
            case "brain": name = "主脑"
            case "delegation": name = "子代理"
            default: name = new.id.hasPrefix("call.") ? "通话" : "后台模型"
            }
            if old.model_id != new.model_id || old.provider_ref != new.provider_ref {
                parts.append("\(name)模型：\(old.model_id ?? "未设置") → \(new.model_id ?? "未设置")")
            }
            if old.inherit_from != new.inherit_from {
                parts.append(new.inherit_from == "brain" ? "\(name)：跟随主脑" : "\(name)：\(ModelSettingsPresentation(snapshot: after).routeName(new))")
            }
            if old.parameters.thinking != new.parameters.thinking || old.parameters.reasoning_effort != new.parameters.reasoning_effort {
                let oldLevel = strength(old), newLevel = strength(new)
                parts.append(oldLevel == newLevel ? "\(name)思考设置已更改" : "\(name)思考强度：\(oldLevel) → \(newLevel)")
            }
            if old.parameters.voice != new.parameters.voice { parts.append("\(name)声音：\(old.parameters.voice ?? "默认") → \(new.parameters.voice ?? "默认")") }
            if old.parameters.context_limit != new.parameters.context_limit { parts.append("\(name)上下文上限已更改") }
            if old.parameters.max_output_tokens != new.parameters.max_output_tokens { parts.append("\(name)最大输出已更改") }
            if old.parameters.temperature != new.parameters.temperature { parts.append("\(name)温度已更改") }
            if old.parameters.extra_body != new.parameters.extra_body { parts.append("\(name)高级参数已更改") }
            if old.ordered_fallbacks != new.ordered_fallbacks { parts.append("\(name)备用模型已更改") }
        }
        return parts.isEmpty ? "更改模型设置" : parts.joined(separator: "；")
    }

    private func strength(_ role: ModelSettingsRole) -> String {
        if role.parameters.thinking?.enabled == false { return "关" }
        return role.parameters.reasoning_effort.map(ModelSettingsParameters.reasoningTitle) ?? "由服务商决定"
    }
}
struct ModelSettingsMac: Decodable, Identifiable, Sendable {
    var device_id: String
    var purpose: String
    var label: String?
    var public_x963_b64: String?
    var key_sha256: String?
    var id: String { device_id }
}
struct ModelSettingsCatalogItem: Decodable, Identifiable, Equatable, Sendable {
    var id: String
    var display_name: String?
    var source: String?
    var purpose: String?
    var reasoning_efforts: [String]?
    var thinking_toggle: Bool?
    var voices: [String]?
    var dialect: String? = nil
    var transcription_model: String? = nil
}
struct ModelSettingsCatalog: Decodable, Sendable {
    var status: String
    var source: String
    var fetched_at: String
    var models: [ModelSettingsCatalogItem]
    var safe_error: String?
    var message: String?
    var next_offset: Int?
    var draft_id: String
    var change_sha256: String
    var provider_ref: String
    var credential_ref: String?
    var credential_version: Int?
}

enum ModelSettingsError: LocalizedError {
    case server(String), incomplete, changed, connectionTestFailed(String?)
    var errorDescription: String? {
        switch self {
        case .server("MODEL_SETTINGS_REVISION_CONFLICT"): return "设置已在另一台设备修改。已读取最新设置，请重新检查并确认。"
        case .server("MODEL_SETTINGS_KEY_REENTRY_REQUIRED"): return "那一版的密钥已被替换，请在服务商详情中重新填写，再检查改回去的版本。"
        case .server("MODEL_SETTINGS_MAC_UNAUTHORIZED"): return "请先在这台 Mac 上登记模型设置。"
        case .server("MODEL_SETTINGS_MAC_KEY_CHANGED"): return "Mac 的签名密钥已变化，请刷新授权列表后重新检查。"
        case .server("MODEL_SETTINGS_URL_INVALID"): return "服务地址不正确，请填写完整的 HTTPS 地址。"
        case .server("MODEL_SETTINGS_URL_PRIVATE"): return "服务地址不可用于连接，请检查地址。"
        case .server("MODEL_SETTINGS_DESTINATION_UNRESOLVED"): return "无法找到服务商，请检查服务地址和网络。"
        case .server("MODEL_SETTINGS_KEY_INVALID"): return "密钥格式不正确，请检查后重试。"
        case .server(let code): return "模型设置操作失败（\(code)），请检查后重试。"
        case .incomplete: return "未读完冻结草稿，请重新读取后确认。"
        case .changed: return "连接或身份已变化，请重新检查设置。"
        case .connectionTestFailed(let code):
            switch code {
            case "invalid_api_key", "authentication_error": return "密钥无效，请检查后重试。"
            case "insufficient_balance": return "服务商账户余额不足，请充值后重试。"
            case "model_not_found": return "服务商找不到验证模型，请检查模型或账户权限。"
            case "rate_limit_exceeded": return "服务商请求过于频繁，请稍后再试。"
            case "MODEL_SETTINGS_PROVIDER_REJECTED": return "服务商拒绝连接，请检查密钥和账户权限。"
            case "MODEL_SETTINGS_PROBE_TIMEOUT": return "连接超时，请检查网络后重试。"
            default: return "连接验证失败，请检查密钥或服务商状态。"
            }
        }
    }
}
