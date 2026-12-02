import CryptoKit
import Foundation
import LocalAuthentication
import Security
import XCTest
@testable import HealthKitExporter

@MainActor
final class AssistantModelSettingsTests: XCTestCase {
    func testOwnerPresentationGroupsOnlineShapedProvidersAndModels() throws {
        func provider(_ id: String, _ host: String, _ ref: String?, _ protocolName: String = "chat_completions") -> ModelSettingsProvider {
            .init(id: id, display_name: id, wire_protocol: protocolName, base_url: "https://" + host, credential_ref: ref)
        }
        let providers = [provider("deepseek-paios", "deepseek.invalid", "deepseek"),
            provider("opencode-go-paios", "opencode.invalid", "opencode"),
            provider("siliconflow-paios", "siliconflow.invalid", "siliconflow"),
            provider("dashscope-paios", "dashscope.invalid", "dashscope"),
            .init(id: "dashscope-voice", display_name: "dashscope-voice", wire_protocol: "dashscope_realtime",
                  base_url: "wss://dashscope.invalid", credential_ref: "dashscope", region: "cn-beijing"),
            provider("executor-deepseek", "deepseek.invalid", "executor-key"),
            provider("executor-siliconflow", "siliconflow.invalid", "siliconflow"),
            provider("migration-ocr-assets", "assets.invalid", nil),
            provider("candidate-client-wake", "wake.invalid", nil),
            provider("local-runtime", "local.invalid", nil, "local_onnx")]
        let names = ["brain", "delegation", "cron", "call.intent"] + ["approval", "background_review", "call_intent", "compression", "curator", "goal_judge", "kanban_decomposer", "mcp", "memory_query_rewrite", "moa_aggregator", "moa_reference", "monitor", "profile_describer", "review", "skills_hub", "triage_specifier", "tts_audio_tags", "vision"].map { "auxiliary." + $0 }
        var roles = ["owner", "workshop", "builder"].flatMap { profile in
            names.map { ModelSettingsRole(id: $0, profile: profile, provider_ref: "deepseek-paios", model_id: "deepseek-flash", activation_boundary: "brain_idle") }
        }
        roles += (0..<7).map { ModelSettingsRole(id: "local.fixture\($0)", profile: "local", provider_ref: "local-runtime", model_id: "local.onnx", activation_boundary: "read_only") }
        roles += (0..<9).map { index in ModelSettingsRole(id: "executor.fixture\(index)", profile: "executor", provider_ref: index == 0 ? "executor-deepseek" : "local-runtime", model_id: index == 0 ? "deepseek-flash" : "local.onnx", activation_boundary: "brain_idle") }
        let brain = try XCTUnwrap(roles.first { $0.profile == "owner" && $0.id == "brain" })
        let snapshot = ModelSettingsSnapshot(environment_id: "fixture", revision: 11, desired: 11, groups: [:],
            providers: providers, roles: roles,
            credentials: [.init(credential_ref: "executor-key", version: 1, configured: true, last4: "1234", updated_at: nil, test_status: "passed"),
                          .init(credential_ref: "opencode", version: 1, configured: true, last4: "5678", updated_at: nil, test_status: "untested")])
        let display = ModelSettingsPresentation(snapshot: snapshot)
        XCTAssertEqual(display.providers.map(\.id), ["deepseek-paios", "opencode-go-paios", "siliconflow-paios", "dashscope-paios", "dashscope-voice"])
        XCTAssertEqual(display.aliases(of: providers[0]).map(\.id), ["executor-deepseek"])
        XCTAssertEqual(display.credentialStatus(providers[5]), "已连接 · 尾号 1234")
        XCTAssertEqual(display.credentialStatus(providers[1]), "已保存，未验证")
        XCTAssertNil(roles.first { $0.profile == "owner" && $0.id == "delegation" }?.inherit_from)
        XCTAssertEqual(display.models(for: providers[0]).first?.users, "主脑、子代理、通话、后台 20 项")
        var parameters = brain.parameters
        parameters.selectReasoning("high")
        XCTAssertEqual(parameters.reasoning_effort, "high")
        XCTAssertEqual(parameters.thinking?.enabled, true)
        parameters.selectReasoning("off")
        XCTAssertEqual(parameters.thinking?.enabled, false)
        XCTAssertNil(parameters.reasoning_effort)
    }

    func testConfiguredCatalogDrivesRoutesAndInheritanceDrafts() async throws {
        let textProvider = ModelSettingsProvider(id: "text-provider", display_name: "文字服务", wire_protocol: "chat_completions",
            base_url: "https://text.example", credential_ref: "text", catalog_capability: "unavailable",
            models: [.init(id: "text-model", display_name: "文字模型", purpose: "text", reasoning_efforts: ["low", "high"], thinking_toggle: true)])
        let voiceProvider = ModelSettingsProvider(id: "voice-provider", display_name: "语音服务", wire_protocol: "dashscope_realtime",
            base_url: "wss://voice.example", credential_ref: "voice", region: "cn-beijing", catalog_capability: "unavailable",
            models: [.init(id: "voice-model", purpose: "realtime_voice", voices: ["voice-one", "voice-two"],
                           dialect: "nested-audio", transcription_model: "speech-model")])
        let textItem = ModelSettingsCatalogItem(id: "text-model", display_name: "文字模型", source: "configured", purpose: "text",
            reasoning_efforts: ["low", "high"], thinking_toggle: true, voices: nil)
        let visionItem = ModelSettingsCatalogItem(id: "vision-model", display_name: nil, source: "configured", purpose: "vision",
            reasoning_efforts: nil, thinking_toggle: nil, voices: nil)
        let voiceItem = ModelSettingsCatalogItem(id: "voice-model", display_name: nil, source: "configured", purpose: "realtime_voice",
            reasoning_efforts: nil, thinking_toggle: nil, voices: ["voice-one", "voice-two"],
            dialect: "nested-audio", transcription_model: "speech-model")
        let catalog = ModelSettingsCatalog(status: "available", source: "configured", fetched_at: "2026-11-18", models: [textItem, visionItem],
            safe_error: "provider_no_list", message: nil, next_offset: nil, draft_id: "draft", change_sha256: "fixture", provider_ref: "text-provider",
            credential_ref: "text", credential_version: 1)
        var voiceCatalog = catalog; voiceCatalog.provider_ref = voiceProvider.id; voiceCatalog.models = [voiceItem]
        let brain = ModelSettingsRole(id: "brain", profile: "owner", provider_ref: "old", model_id: "old-model", activation_boundary: "brain_idle")
        let delegation = ModelSettingsRole(id: "delegation", profile: "owner", provider_ref: "old", model_id: "old-model", activation_boundary: "brain_idle")
        let call = ModelSettingsRole(id: "call.qwen", profile: "owner", provider_ref: "voice-provider", model_id: "old-voice",
            parameters: .init(voice: "voice-one"), activation_boundary: "brain_idle")
        let auxiliary = ModelSettingsRole(id: "compression", profile: "owner", disabled: true, activation_boundary: "brain_idle")
        let display = ModelSettingsPresentation(snapshot: .init(environment_id: "fixture", revision: 1, desired: 1, groups: [:],
            providers: [textProvider, voiceProvider], roles: [brain, delegation, call, auxiliary]))
        XCTAssertEqual(display.providers(for: "text").map(\.id), [textProvider.id])
        XCTAssertEqual(display.providers(for: "realtime_voice").map(\.id), [voiceProvider.id])
        XCTAssertEqual(display.models(in: catalog, purpose: "text").map(\.id), [textItem.id, visionItem.id])
        XCTAssertEqual(display.models(in: catalog, purpose: "vision").map(\.id), [visionItem.id])
        XCTAssertTrue(display.models(in: catalog, purpose: "realtime_voice").isEmpty)
        XCTAssertEqual(display.models(in: voiceCatalog, purpose: "realtime_voice").map(\.id), [voiceItem.id])
        var inheritedBrain = brain; inheritedBrain.provider_ref = textProvider.id; inheritedBrain.parameters.temperature = 1
        let child = ModelSettingsRole(id: "call.intent", profile: "owner", parameters: .init(temperature: 0),
                                      inherit_from: "brain", activation_boundary: "brain_idle")
        let inherited = ModelSettingsPresentation(snapshot: .init(environment_id: "fixture", revision: 1, desired: 1, groups: [:],
            providers: [textProvider], roles: [child, inheritedBrain]))
        XCTAssertEqual(inherited.probe(for: textProvider, customModel: "text-model")?.parameters.temperature, 0)
        XCTAssertEqual(display.advancedRoles.map(\.id), ["compression"])
        XCTAssertEqual(display.advancedRouteName(auxiliary), "未启用")
        let providerObject = try AssistantModelSettingsWire.object([textProvider, voiceProvider])
        let reloaded = try JSONDecoder().decode(ModelSettingsProvider.self, from: JSONEncoder().encode(voiceProvider))
        XCTAssertEqual(reloaded.models?.first?.dialect, "nested-audio")
        XCTAssertEqual(reloaded.models?.first?.transcription_model, "speech-model")
        XCTAssertNoThrow(try AssistantCentralTextWire.encode("model_settings_draft", fields: ["control_id": "fixture", "request": [
            "expected_revision": 1, "providers": providerObject, "roles": [], "change_summary": "配置模型"]]))
        var keyless = textProvider; keyless.credential_ref = nil
        XCTAssertNoThrow(try AssistantCentralTextWire.encode("model_settings_draft", fields: ["control_id": "fixture", "request": [
            "expected_revision": 1, "providers": try AssistantModelSettingsWire.object([keyless]), "roles": [], "change_summary": "配置模型"]]))
        var invalid = textProvider; invalid.models?[0].reasoning_efforts = ["invalid"]
        XCTAssertThrowsError(try AssistantCentralTextWire.encode("model_settings_draft", fields: ["control_id": "fixture", "request": [
            "expected_revision": 1, "providers": try AssistantModelSettingsWire.object([invalid]), "roles": [], "change_summary": "配置模型"]]))
        let f = ModelSettingsFixture(); await f.load()
        for role in [brain, delegation] {
            let changes = display.routeChanges(role, provider: textProvider, item: textItem, option: "high")
            await f.model.prepareRoutes(roles: changes, summary: "选择文字模型")
            let sent = try XCTUnwrap((f.draftRequest["roles"] as? [[String: Any]])?.first)
            XCTAssertEqual(sent["provider_ref"] as? String, textProvider.id)
            XCTAssertEqual(sent["model_id"] as? String, textItem.id)
            XCTAssertEqual((sent["parameters"] as? [String: Any])?["reasoning_effort"] as? String, "high")
        }
        let callChanges = display.routeChanges(call, provider: voiceProvider, item: voiceItem, option: "voice-two")
        await f.model.prepareRoutes(roles: callChanges, summary: "选择通话模型")
        let sentCall = try XCTUnwrap((f.draftRequest["roles"] as? [[String: Any]])?.first)
        XCTAssertEqual(sentCall["model_id"] as? String, voiceItem.id)
        XCTAssertEqual((sentCall["parameters"] as? [String: Any])?["voice"] as? String, "voice-two")
        XCTAssertNil((sentCall["parameters"] as? [String: Any])?["extra_body"])
        var withoutCall = display.snapshot
        withoutCall.roles.removeAll { $0.id == "call.qwen" }
        let newCall = ModelSettingsPresentation(snapshot: withoutCall).routeChanges(.optionalCallVoice,
            provider: voiceProvider, item: voiceItem, option: "voice-two")
        await f.model.prepareRoutes(roles: newCall, summary: "选择通话模型")
        let sentNewCall = try XCTUnwrap((f.draftRequest["roles"] as? [[String: Any]])?.first)
        XCTAssertEqual(sentNewCall["id"] as? String, "call.qwen")
        XCTAssertEqual(sentNewCall["provider_ref"] as? String, voiceProvider.id)
        XCTAssertEqual(sentNewCall["model_id"] as? String, voiceItem.id)
        XCTAssertNil((sentNewCall["parameters"] as? [String: Any])?["extra_body"])
        var follows = delegation; follows.provider_ref = nil; follows.model_id = nil; follows.inherit_from = "brain"
        await f.model.prepareRoutes(roles: [follows], summary: "跟随主脑")
        let sentFollow = try XCTUnwrap((f.draftRequest["roles"] as? [[String: Any]])?.first)
        XCTAssertEqual(sentFollow["inherit_from"] as? String, "brain")
        XCTAssertNil(sentFollow["provider_ref"])
        XCTAssertNil(sentFollow["model_id"])
        var review = try XCTUnwrap(f.model.review)
        review.before = display.snapshot
        review.after = display.snapshot
        review.after.roles[0] = try XCTUnwrap(display.routeChanges(brain, provider: textProvider, item: textItem, option: "high").first)
        review.draft.preview = .init(change_summary: "主脑：错误摘要", key: nil)
        XCTAssertEqual(review.summary, "主脑：文字服务 · text-model · 强度 高（原：old-model）")
    }

    func testConfiguredModelConnectionRequiresMatchingSuccessfulResult() async throws {
        let f = ModelSettingsFixture(); await f.load()
        let role = try XCTUnwrap(f.model.snapshot?.roles.first)
        let provider = try XCTUnwrap(f.model.snapshot?.providers.first)
        f.probeStatus = "failed"
        await f.model.testConnection(role: role, providers: [provider])
        XCTAssertNil(f.model.testResult)
        XCTAssertNotNil(f.model.error)
        f.probeStatus = "passed"; f.probeDraftID = "other-draft"
        await f.model.testConnection(role: role, providers: [provider])
        XCTAssertNil(f.model.testResult)
        XCTAssertNotNil(f.model.error)
        f.probeDraftID = "draft"
        await f.model.testConnection(role: role, providers: [provider])
        XCTAssertEqual(f.model.testResult, "连接成功")
    }

    func testQuarantinedSettingsExposeAnExplicitOwnerState() {
        let group = ModelSettingsGroup(desired: 3, effective: 2, status: "failed", error: "MODEL_SETTINGS_QUARANTINED")
        let snapshot = ModelSettingsSnapshot(environment_id: "fixture", revision: 3, desired: 3, groups: ["brain": group])
        XCTAssertEqual(snapshot.activationText, "设置已隔离，请检查存储审计后重新配置")
        XCTAssertEqual(group.failureText, "设置已隔离，请检查存储审计后重新配置")
    }

    func testCallPresentationUsesEffectiveRouteWhileChangesArePending() async throws {
        let f = ModelSettingsFixture(); f.revision = 2; f.voiceVersions = true; await f.load()
        let desired = ModelSettingsPresentation(snapshot: try XCTUnwrap(f.model.snapshot))
        let current = ModelSettingsPresentation(snapshot: try XCTUnwrap(f.model.currentCallSnapshot))
        XCTAssertEqual(desired.callRole?.model_id, "voice-new")
        XCTAssertEqual(current.callRole?.model_id, "voice-old")
    }

    func testHistoricalQuarantineIsVisibleOnReadAndWatchWhileCurrentSettingsStayUsable() async throws {
        let f = ModelSettingsFixture(); f.quarantinedHistory = true; await f.load()
        XCTAssertEqual(f.model.snapshot?.activationText, "已生效")
        XCTAssertEqual(f.model.snapshot?.integrity?.object_count, 1)
        XCTAssertEqual(f.model.snapshot?.integrity?.objects.first?.paths, "[\"/providers/0/region\"]")
        XCTAssertTrue(f.model.snapshot?.integrity?.notice.contains("部分存储记录已隔离") == true)
        f.model.receive(.output(try f.state(desired: 1)))
        XCTAssertNil(f.model.snapshot?.integrity)
    }

    func testInstalledOCRRolesRemainEditableWithoutClientStartupSemantics() {
        for part in ["det", "cls", "rec"] {
            let role = ModelSettingsRole(id: "executor.ocr.\(part)", profile: "executor", provider_ref: "local-runtime", model_id: "installed.onnx", activation_boundary: "brain_idle")
            XCTAssertTrue(role.editable)
            XCTAssertTrue(role.isInstalledOCR)
            XCTAssertTrue(role.isInstalledArtifactModel)
            XCTAssertFalse(role.isClientStartupModel)
            XCTAssertEqual(role.activationDescription, "brain_idle")
        }
        let text = ModelSettingsRole(id: "brain", profile: "owner", activation_boundary: "brain_idle")
        XCTAssertTrue(text.editable)
        XCTAssertFalse(text.isInstalledArtifactModel)
        XCTAssertFalse(text.isClientStartupModel)
    }

    func testClientStartupSnapshotComesFromInitialWatchWithoutOpeningEditor() async throws {
        let f = ModelSettingsFixture()
        var received: AssistantModelSettingsWire.ClientModels?
        f.model.clientModelsObserver = { state, _ in received = state.client_models }
        await f.load()
        XCTAssertEqual(received?.semantics, .committed_startup_snapshot)
        XCTAssertEqual(received?.revision, 1)
        XCTAssertEqual(received?.roles.first?.role, "client.apple.wakeword")
        XCTAssertEqual(received?.roles.first?.model_id, "fixture-installed-bundle")
    }
    func testProviderParametersSurviveEditsAndRejectInvalidJSON() throws {
        var parameters = ModelSettingsParameters()
        try parameters.setExtraBodyJSON(#"{"thinking_budget":4096,"options":{"enabled":true,"items":[null,"vendor"]}}"#)
        let extras = parameters.extra_body
        parameters.max_output_tokens = 2048
        parameters.dimensions = 1024
        let decoded = try JSONDecoder().decode(ModelSettingsParameters.self, from: JSONEncoder().encode(parameters))
        XCTAssertEqual(decoded.extra_body, extras)
        XCTAssertEqual(decoded.dimensions, 1024)
        XCTAssertThrowsError(try parameters.setExtraBodyJSON("[]"))
        XCTAssertEqual(parameters.extra_body, extras)
        try parameters.setExtraBodyJSON("")
        XCTAssertNil(parameters.extra_body)
    }

    func testFrozenReviewPinsEveryPageAndSignsExactlyTheReviewedDraft() async throws {
        let f = ModelSettingsFixture(); await f.load()
        var role = f.role(model: "new-model")
        role.parameters.reasoning_effort = "max"
        role.ordered_fallbacks = [ModelSettingsRoute(provider_ref: "provider", model_id: "backup", parameters: .init(reasoning_effort: "max"))]
        await f.model.prepareRoutes(roles: [role], summary: "更换主脑")
        let review = try XCTUnwrap(f.model.review)
        XCTAssertEqual(review.pageCount, 2)
        XCTAssertEqual(review.after.roles.last?.model_id, "new-model")
        XCTAssertEqual(review.after.roles.last?.parameters.reasoning_effort, "max")
        XCTAssertEqual(review.after.roles.last?.ordered_fallbacks.first?.parameters.reasoning_effort, "max")
        XCTAssertEqual(review.before.roles.last?.model_id, "original-model")
        XCTAssertTrue(review.payloadText.contains("更换主脑"))
        await f.model.confirm(review)
        let bytes = try XCTUnwrap(f.signed)
        let statement = try XCTUnwrap(JSONSerialization.jsonObject(with: bytes) as? [String: Any])
        XCTAssertEqual(statement["draft_id"] as? String, review.draft.draft_id)
        XCTAssertEqual(statement["change_sha256"] as? String, review.draft.change_sha256)
        XCTAssertEqual(statement["nonce"] as? String, review.nonce)
        XCTAssertEqual(statement["expected_revision"] as? Int, 1)
        XCTAssertEqual(f.model.snapshot?.desired, 2)
        XCTAssertEqual(f.model.snapshot?.activationText, "已保存，当前任务结束后生效")
        XCTAssertNil(f.model.review)
    }

    func testLiveVoiceAndEgressProxySurviveWireEncodingAndFrozenReview() async throws {
        let f = ModelSettingsFixture(); await f.load()
        let provider = ModelSettingsProvider(id: "openai-live", display_name: "OpenAI Live",
            wire_protocol: "openai_live", base_url: "https://api.openai.com/v1", credential_ref: "live-key",
            egress_proxy: "https://relay.example:18443")
        let role = ModelSettingsRole(id: "call.voice", profile: "owner", provider_ref: "openai-live",
            model_id: "gpt-live-1", parameters: ModelSettingsParameters(voice: "cedar"),
            ordered_fallbacks: [], activation_boundary: "brain_idle")
        await f.model.prepareRoutes(providers: [provider], roles: [role], summary: "启用实时通话语音")

        let review = try XCTUnwrap(f.model.review)
        XCTAssertEqual(review.after.providers.first?.wire_protocol, "openai_live")
        XCTAssertEqual(review.after.providers.first?.egress_proxy, "https://relay.example:18443")
        XCTAssertEqual(review.after.roles.first?.id, "call.voice")
        XCTAssertEqual(review.after.roles.first?.model_id, "gpt-live-1")
        XCTAssertEqual(review.after.roles.first?.parameters.voice, "cedar")
        XCTAssertTrue(review.payloadText.contains("https://relay.example:18443"))
        XCTAssertTrue(review.payloadText.contains("gpt-live-1"))
        XCTAssertTrue(review.payloadText.contains("cedar"))

        let providers = try XCTUnwrap(f.draftRequest["providers"] as? [[String: Any]])
        XCTAssertEqual(providers.first?["wire_protocol"] as? String, "openai_live")
        XCTAssertEqual(providers.first?["egress_proxy"] as? String, "https://relay.example:18443")
        let roles = try XCTUnwrap(f.draftRequest["roles"] as? [[String: Any]])
        XCTAssertEqual(roles.first?["id"] as? String, "call.voice")
        XCTAssertEqual(roles.first?["model_id"] as? String, "gpt-live-1")
        XCTAssertEqual((roles.first?["parameters"] as? [String: Any])?["voice"] as? String, "cedar")

        await f.model.confirm(review)
        let statement = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(f.signed)) as? [String: Any])
        XCTAssertEqual(statement["draft_id"] as? String, review.draft.draft_id)
        XCTAssertEqual(statement["change_sha256"] as? String, review.draft.change_sha256)
    }

    func testOptionalCallVoiceIsDisabledWithoutImplicitRoute() throws {
        let role = ModelSettingsRole.optionalCallVoice
        XCTAssertEqual(role.id, "call.voice")
        XCTAssertEqual(role.profile, "owner")
        XCTAssertEqual(role.disabled, true)
        XCTAssertNil(role.provider_ref)
        XCTAssertNil(role.model_id)
        XCTAssertNil(role.parameters.voice)
        XCTAssertTrue(role.ordered_fallbacks.isEmpty)

        let encoded = try XCTUnwrap(AssistantModelSettingsWire.object(role) as? [String: Any])
        XCTAssertEqual(encoded["disabled"] as? Bool, true)
        XCTAssertNil(encoded["provider_ref"])
        XCTAssertNil(encoded["model_id"])
        let parameters = try XCTUnwrap(encoded["parameters"] as? [String: Any])
        XCTAssertNil(parameters["voice"])
    }

    func testSelectedModelSettingsReachAuthorityAfterReconnectDuringSigning() async throws {
        let f = ModelSettingsFixture(); await f.load()
        await f.model.prepareResume()
        let review = try XCTUnwrap(f.model.review)
        f.model.signer = { bytes, _ in
            f.signed = bytes
            f.model.receive(.detached)
            f.attach()
            return Data([1, 2, 3])
        }
        await f.model.confirm(review)
        XCTAssertEqual(f.mutations, 1)
        XCTAssertTrue(f.operations.contains("model_settings_resume"))
    }

    func testModelSettingsExpiryIsDecidedByAuthority() async throws {
        let f = ModelSettingsFixture(); await f.load()
        await f.model.prepareResume()
        var review = try XCTUnwrap(f.model.review)
        review.draft.expires_at_ms = 0
        f.expired = true
        f.model.signer = { bytes, _ in
            f.signed = bytes
            f.model.receive(.detached)
            f.attach()
            return Data([1, 2, 3])
        }
        await f.model.confirm(review)
        XCTAssertTrue(f.operations.contains("model_settings_resume"))
        XCTAssertEqual(f.mutations, 0)
        XCTAssertTrue(f.model.error?.contains("MODEL_SETTINGS_DRAFT_EXPIRED") == true)
    }

    func testIncompleteDraftCannotBeConfirmedAndCASRequiresFreshReview() async throws {
        let f = ModelSettingsFixture(); await f.load()
        f.failSecondPage = true
        await f.model.prepareResume()
        XCTAssertNil(f.model.review)
        XCTAssertEqual(f.mutations, 0)
        f.failSecondPage = false
        await f.model.prepareResume()
        f.conflict = true
        await f.model.confirm(try XCTUnwrap(f.model.review))
        XCTAssertNil(f.model.review)
        XCTAssertEqual(f.model.snapshot?.revision, 3)
        XCTAssertTrue(f.model.error?.contains("重新检查") == true)
        XCTAssertEqual(f.mutations, 0)
    }

    func testUnauthorizedMacReadsButCannotDraft() async throws {
        let f = ModelSettingsFixture(deviceClass: "mac"); await f.load()
        XCTAssertNotNil(f.model.snapshot)
        XCTAssertFalse(f.model.authorized)
        XCTAssertFalse(f.model.canWrite)
        await f.model.prepareResume()
        XCTAssertNil(f.model.review)
        XCTAssertFalse(f.operations.contains("model_settings_draft"))
    }

    func testPairedMacRegistersAndSavesSelectedReasoningEffort() async throws {
        let f = ModelSettingsFixture(deviceClass: "mac"); await f.load()
        await f.model.publishMacKey(principalID: "owner") {
            (P256.Signing.PrivateKey().publicKey.x963Representation, Curve25519.KeyAgreement.PrivateKey())
        }
        XCTAssertTrue(f.model.canWrite)
        var role = f.role(model: "deepseek-flash")
        role.parameters.reasoning_effort = "high"
        XCTAssertEqual(ModelSettingsParameters.reasoningTitle("high"), "高")
        await f.model.prepareRoutes(roles: [role], summary: "设置主脑推理强度")
        XCTAssertTrue(try XCTUnwrap(f.model.review).summary.contains("强度 高"))
        await f.model.confirm(try XCTUnwrap(f.model.review))
        XCTAssertEqual(f.model.snapshot?.roles.first?.parameters.reasoning_effort, "high")
    }

    func testCancelledTouchIDShowsReasonWithoutSaving() async throws {
        let f = ModelSettingsFixture(); await f.load()
        await f.model.prepareResume()
        let review = try XCTUnwrap(f.model.review)
        f.model.signer = { _, _ in throw LAError(.userCancel) }
        await f.model.confirm(review)
        XCTAssertEqual(f.model.error, "Touch ID 确认已取消，设置未更改。")
        XCTAssertEqual(f.mutations, 0)
        XCTAssertFalse(f.operations.contains("model_settings_resume"))
    }

    func testConcurrentMacRegistrationsDoNotReplaceKeyBeforePublication() async throws {
        let f = ModelSettingsFixture(deviceClass: "mac"); await f.load()
        var pending: CheckedContinuation<Void, Never>?
        let first = Task {
            await f.model.publishMacKey(principalID: "owner") {
                await withCheckedContinuation { pending = $0 }
                return (P256.Signing.PrivateKey().publicKey.x963Representation, Curve25519.KeyAgreement.PrivateKey())
            }
        }
        for _ in 0..<100 { if pending != nil { break }; await Task.yield() }
        let resume = try XCTUnwrap(pending)
        var createdSecondKey = false
        await f.model.publishMacKey(principalID: "owner") {
            createdSecondKey = true
            return (P256.Signing.PrivateKey().publicKey.x963Representation, Curve25519.KeyAgreement.PrivateKey())
        }
        resume.resume(); await first.value
        XCTAssertFalse(createdSecondKey)
        XCTAssertTrue(f.model.authorized)
    }

    func testSecurityErrorDoesNotExposeOSStatus() async throws {
        let f = ModelSettingsFixture(); await f.load()
        let errors: [any Error] = [NSError(domain: NSOSStatusErrorDomain, code: -34018), CryptoKitError.authenticationFailure]
        for error in errors {
            f.model.reportError(error)
            XCTAssertEqual(f.model.error, "无法使用这台设备的安全密钥，请检查系统设置或重新登记。")
        }
        f.model.reportError(NSError(domain: NSOSStatusErrorDomain, code: Int(errSecUserCanceled)))
        XCTAssertEqual(f.model.error, "Touch ID 确认已取消，设置未更改。")
    }

    func testMissingMacKeyOffersRegistrationAgainWithoutSaving() async throws {
        let f = ModelSettingsFixture(deviceClass: "mac"); f.macAuthorized = true; await f.load()
        await f.model.prepareResume()
        let review = try XCTUnwrap(f.model.review)
        f.model.signer = { _, _ in throw AssistantPaymentKeys.KeyError.missing }
        await f.model.confirm(review)
        XCTAssertFalse(f.model.authorized)
        XCTAssertNil(f.model.review)
        XCTAssertEqual(f.model.error, "这台 Mac 的安全密钥未登记，请重新登记。")
        XCTAssertEqual(f.mutations, 0)
        await f.model.publishMacKey(principalID: "owner") {
            (P256.Signing.PrivateKey().publicKey.x963Representation, Curve25519.KeyAgreement.PrivateKey())
        }
        XCTAssertTrue(f.model.authorized)
    }

    func testInitialWatchClosesReadSubscribeRace() async throws {
        let f = ModelSettingsFixture(); f.changeOnWatch = true; await f.load()
        XCTAssertEqual(f.model.snapshot?.revision, 2)
        XCTAssertEqual(f.model.snapshot?.desired, 2)
    }

    func testInitialAttachmentAndExplicitOpenReadOnceAndWatchOnce() async throws {
        let f = ModelSettingsFixture(); await f.load(); await f.settle()
        XCTAssertEqual(f.operations.filter { $0 == "model_settings_read" }.count, 2)
        XCTAssertEqual(f.operations.filter { $0 == "model_settings_watch" }.count, 1)
        await f.model.open()
        XCTAssertEqual(f.operations.filter { $0 == "model_settings_read" }.count, 2)
        await f.model.refresh()
        XCTAssertEqual(f.operations.filter { $0 == "model_settings_read" }.count, 4)
        XCTAssertEqual(f.operations.filter { $0 == "model_settings_watch" }.count, 1)
    }

    func testReceiptAndStateBurstUpdatesActivationWithoutReadingRoutes() async throws {
        let f = ModelSettingsFixture(); await f.load(); await f.settle()
        let operations = f.operations, roles = f.model.snapshot?.roles
        for _ in 0..<20 {
            f.model.receive(.output(try f.state(desired: 2)))
            f.model.receive(.output(try f.receipt()))
        }
        await f.settle()
        XCTAssertEqual(f.operations, operations)
        XCTAssertEqual(f.model.snapshot?.desired, 2)
        XCTAssertEqual(f.model.snapshot?.groups["brain"]?.status, "pending")
        XCTAssertEqual(f.model.snapshot?.revision, 1)
        XCTAssertEqual(f.model.snapshot?.roles, roles)
        XCTAssertEqual(f.model.snapshot?.activationText, "已保存，当前任务结束后生效")
        f.model.receive(.output(try f.state(desired: 1)))
        f.model.receive(.output(try f.state(desired: 9, environment: "other")))
        f.model.receive(.output(try f.state(desired: 9, session: "other")))
        XCTAssertEqual(f.model.snapshot?.desired, 2)
    }

    func testLaterOpenReadsRemoteDesiredRevisionOnceAndThenUsesCache() async throws {
        let f = ModelSettingsFixture(); await f.load(); await f.settle()
        let operations = f.operations
        f.revision = 2
        f.model.receive(.output(try f.state(desired: 2)))
        await f.settle()
        XCTAssertEqual(f.operations, operations)
        XCTAssertEqual(f.model.snapshot?.revision, 1)
        XCTAssertEqual(f.model.snapshot?.desired, 2)
        await f.model.open()
        XCTAssertEqual(f.model.snapshot?.revision, 2)
        XCTAssertEqual(f.model.snapshot?.desired, 2)
        XCTAssertEqual(f.operations.filter { $0 == "model_settings_read" }.count, 4)
        XCTAssertEqual(f.operations.filter { $0 == "model_settings_watch" }.count, 1)
        let refreshed = f.operations
        await f.model.open(); await f.settle()
        XCTAssertEqual(f.operations, refreshed)
    }

    func testRepeatedAttachmentKeepsReviewAndReconnectRegistersNewWatch() async throws {
        let f = ModelSettingsFixture(); await f.load(); await f.settle()
        await f.model.prepareResume()
        let review = try XCTUnwrap(f.model.review), operations = f.operations
        f.attach(); await f.settle()
        XCTAssertEqual(f.model.review?.draft.draft_id, review.draft.draft_id)
        XCTAssertEqual(f.operations, operations)
        f.model.receive(.detached)
        f.model.receive(.output(try f.state(desired: 9)))
        XCTAssertNil(f.model.snapshot)
        f.attach(); await f.settle()
        XCTAssertEqual(f.operations.filter { $0 == "model_settings_watch" }.count, 2)
        XCTAssertEqual(f.model.snapshot?.desired, 1)
    }

    func testImmediateWatchPushDoesNotStartReadWatchFeedback() async throws {
        let f = ModelSettingsFixture()
        f.beforeReply = { operation in
            if operation == "model_settings_watch" {
                f.model.receive(.output(try f.state(desired: 2)))
            }
        }
        await f.load(); await f.settle()
        XCTAssertEqual(f.operations.filter { $0 == "model_settings_watch" }.count, 1)
        XCTAssertEqual(f.operations.filter { $0 == "model_settings_read" }.count, 2)
        XCTAssertEqual(f.model.snapshot?.desired, 2)
        XCTAssertEqual(f.model.snapshot?.revision, 1)
    }

    func testStateDuringPagedReadSurvivesWithoutAnotherRead() async throws {
        let f = ModelSettingsFixture()
        f.beforeReply = { operation in
            if operation == "model_settings_read" {
                f.model.receive(.output(try f.state(desired: 2)))
            }
        }
        await f.load(); await f.settle()
        XCTAssertEqual(f.operations.filter { $0 == "model_settings_read" }.count, 2)
        XCTAssertEqual(f.model.snapshot?.revision, 1)
        XCTAssertEqual(f.model.snapshot?.desired, 2)
        XCTAssertEqual(f.model.snapshot?.roles.last?.model_id, "original-model")
    }

    func testDetachedReadCannotPublishAfterSameBindingReattaches() async throws {
        let f = ModelSettingsFixture()
        var interrupted = false
        f.beforeReply = { operation in
            if operation == "model_settings_read", !interrupted {
                interrupted = true
                f.model.receive(.detached)
                f.attach()
            }
        }
        await f.load(); await f.settle()
        XCTAssertTrue(interrupted)
        XCTAssertEqual(f.operations.filter { $0 == "model_settings_watch" }.count, 2)
        XCTAssertEqual(f.operations.filter { $0 == "model_settings_read" }.count, 3)
        XCTAssertEqual(f.model.snapshot?.revision, 1)
        XCTAssertNil(f.model.error)
    }

    func testActivationFailureAndUndoRequireRealKeyReentry() async throws {
        let f = ModelSettingsFixture(); f.failedActivation = true; await f.load()
        XCTAssertEqual(f.model.snapshot?.activationText, "应用失败，仍用原设置")
        f.undoNeedsKey = true
        await f.model.prepareUndo(revision: 0)
        XCTAssertNil(f.model.review)
        XCTAssertTrue(f.model.error?.contains("重新填写") == true)
        XCTAssertEqual(f.mutations, 0)
    }

    func testResumeWorksWithFailedBrainAndReserveCannotFallBelowOne() async throws {
        let f = ModelSettingsFixture(); f.failedActivation = true; await f.load()
        await f.model.prepareBudget(pauseOnLimit: true, reserve: 0)
        XCTAssertNil(f.model.review)
        await f.model.prepareBudget(pauseOnLimit: false, reserve: 1)
        XCTAssertTrue(f.model.review?.payloadText.contains("pause_on_limit") == true)
        f.model.discardReview()
        await f.model.prepareResume(); await f.model.confirm(try XCTUnwrap(f.model.review))
        XCTAssertEqual(f.mutations, 1)
        XCTAssertTrue(f.operations.contains("model_settings_resume"))
        XCTAssertFalse(f.operations.contains(where: { $0.contains("brain") || $0.contains("chat") }))
        XCTAssertEqual(f.model.message, "已恢复，暂停的工作会自动继续")
    }

    func testUnknownCommitReceiptRequiresRefreshInsteadOfSigningAgain() async throws {
        let f = ModelSettingsFixture(); await f.load()
        await f.model.prepareResume()
        f.loseReceipt = true
        await f.model.confirm(try XCTUnwrap(f.model.review))
        XCTAssertNil(f.model.review)
        XCTAssertEqual(f.mutations, 1)
        XCTAssertEqual(f.model.message, "提交结果尚未确认，请刷新查看已保存版本")
        await f.model.refresh()
        XCTAssertEqual(f.model.snapshot?.revision, 2)
    }

    func testKeyOnlyTravelsInPrepareAndNeverEntersFrozenClientState() async throws {
        let f = ModelSettingsFixture(); await f.load()
        var input = "fixture-key-never-persist"
        let provider = try XCTUnwrap(f.model.snapshot?.providers.first)
        let probe = ModelSettingsRoute(provider_ref: provider.id, model_id: "original-model")
        let submission = f.model.prepareKey(provider: provider, key: &input, probe: probe)
        XCTAssertTrue(input.isEmpty)
        await submission?.value
        let review = try XCTUnwrap(f.model.review)
        XCTAssertTrue(f.operations.contains("model_settings_test"))
        XCTAssertEqual(review.draft.action, "set_key")
        XCTAssertFalse(review.payloadText.contains("fixture-key-never-persist"))
        XCTAssertFalse(try AssistantModelSettingsWire.pretty(review.after).contains("fixture-key-never-persist"))
        await f.model.confirm(try XCTUnwrap(f.model.review))
        XCTAssertEqual(f.mutations, 1)
        XCTAssertEqual(f.operations.filter { $0 == "model_settings_set_key" }.count, 2)
    }

    func testFailedKeyValidationCannotBeConfirmed() async throws {
        let f = ModelSettingsFixture(); await f.load()
        f.probeStatus = "failed"
        var input = "fixture-key"
        let provider = try XCTUnwrap(f.model.snapshot?.providers.first)
        await f.model.prepareKey(provider: provider, key: &input, probe: .init(provider_ref: provider.id, model_id: "original-model"))?.value
        XCTAssertTrue(input.isEmpty)
        XCTAssertNil(f.model.review)
        XCTAssertEqual(f.model.error, "连接验证失败，请检查密钥或服务商状态。")
        XCTAssertEqual(f.mutations, 0)
    }

    func testNewLiveProviderUsesOwnerSuppliedProbeAndOneConfirmation() async throws {
        let f = ModelSettingsFixture(deviceClass: "mac"); f.macAuthorized = true; await f.load()
        let provider = ModelSettingsProviderPreset.openAI.provider()
        let display = ModelSettingsPresentation(snapshot: try XCTUnwrap(f.model.snapshot))
        let probe = try XCTUnwrap(display.probe(for: provider, customModel: "voice-model", customVoice: "voice-one"))
        var input = "fixture-key"
        await f.model.prepareKey(provider: provider, key: &input, probe: probe, adding: true)?.value
        let review = try XCTUnwrap(f.model.review)
        XCTAssertEqual((f.draftRequest["provider"] as? [String: Any])?["id"] as? String, provider.id)
        let sent = try XCTUnwrap(f.draftRequest["probe"] as? [String: Any])
        XCTAssertEqual(sent["model_id"] as? String, "voice-model")
        XCTAssertEqual((sent["parameters"] as? [String: Any])?["voice"] as? String, "voice-one")
        XCTAssertNil(f.draftRequest["role"])
        XCTAssertEqual(f.signatures, 0)
        await f.model.confirm(review)
        XCTAssertEqual(f.signatures, 1)
        XCTAssertEqual(f.mutations, 1)
    }

    func testNewOpenCodeProviderSendsVisionSessionHeaderInDraft() async throws {
        let f = ModelSettingsFixture(); await f.load()
        let provider = ModelSettingsProviderPreset.openCode.provider()
        let probe = try XCTUnwrap(ModelSettingsPresentation(snapshot: try XCTUnwrap(f.model.snapshot)).probe(for: provider, customModel: "fixture-model"))
        var input = "fixture-key"
        await f.model.prepareKey(provider: provider, key: &input, probe: probe, adding: true)?.value
        XCTAssertEqual((f.draftRequest["provider"] as? [String: Any])?["session_affinity"] as? String, "x-opencode-session")
        XCTAssertNotNil(f.model.review)
    }

    func testCatalogPagesRetainFrozenIdentityAndUnavailableDiffersFromFailure() async throws {
        let f = ModelSettingsFixture(); await f.load()
        await f.model.loadCatalog(providerRef: "provider")
        XCTAssertEqual(f.model.catalog?.models.map(\.id), ["model-0", "model-1"])
        XCTAssertEqual(f.model.catalog?.models.first?.reasoning_efforts, ["low", "high"])
        f.catalogStatus = "unavailable"; await f.model.loadCatalog(providerRef: "provider")
        XCTAssertEqual(f.model.catalog?.status, "unavailable")
        f.catalogStatus = "failed"; await f.model.loadCatalog(providerRef: "provider")
        XCTAssertEqual(f.model.catalog?.status, "failed")
        XCTAssertNil(f.model.catalog?.message)
    }

    func testPublishedContractExamplesPassProductionCodec() throws {
        let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Contracts/model-settings.v2.json")
        let contract = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any])
        let examples = try XCTUnwrap(contract["examples"] as? [String: [[String: Any]]])
        for (operation, values) in examples {
            for value in values {
                if operation == "model_settings_receipt" || operation == "model_settings_state" {
                    _ = try AssistantCentralTextWire.decode(JSONSerialization.data(withJSONObject: value))
                } else { _ = try AssistantCentralTextWire.encode(operation, fields: value) }
            }
        }
        XCTAssertThrowsError(try AssistantCentralTextWire.encode("model_settings_draft", fields: ["control_id": "bad",
            "request": ["action": "pause", "expected_revision": 1, "pause_on_limit": true, "owner_reserve_cny": 0]]))
        XCTAssertThrowsError(try AssistantCentralTextWire.encode("model_settings_draft", fields: ["control_id": "bad",
            "request": ["expected_revision": 1, "key": "fixture-key"]]))
    }

    func testMacPublicationUsesPairedX25519ProofAndContractHKDF() throws {
        let recipient = Curve25519.KeyAgreement.PrivateKey(), server = Curve25519.KeyAgreement.PrivateKey()
        let publicKey = P256.Signing.PrivateKey().publicKey.x963Representation
        let nonce = Data(repeating: 7, count: 32)
        let challenge = AssistantModelSettingsWire.KeyChallenge(nonce: nonce.base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: ""), expires_in_ms: 1000,
            server_public_key_b64: server.publicKey.rawRepresentation.base64EncodedString(), algorithm: "X25519-HKDF-SHA256-HMAC-SHA256")
        let fields = try AssistantModelSettingsWire.publication(publicKey: publicKey, recipient: recipient, challenge: challenge,
            deviceID: "mac", principalID: "owner")
        let statement = try XCTUnwrap(Data(base64Encoded: XCTUnwrap(fields["statement_b64"] as? String)))
        let signature = try XCTUnwrap(Data(base64Encoded: XCTUnwrap(fields["signature_b64"] as? String)))
        let secret = try server.sharedSecretFromKeyAgreement(with: recipient.publicKey)
        let key = secret.hkdfDerivedSymmetricKey(using: SHA256.self, salt: nonce,
            sharedInfo: Data("paios.model_settings.publish_key.v1".utf8), outputByteCount: 32)
        XCTAssertTrue(HMAC<SHA256>.isValidAuthenticationCode(signature, authenticating: statement, using: key))
        let wrong = SymmetricKey(size: .bits256)
        XCTAssertFalse(HMAC<SHA256>.isValidAuthenticationCode(signature, authenticating: statement, using: wrong))
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: statement) as? [String: String])
        XCTAssertEqual(Set(object.keys), ["purpose", "device_id", "principal_id", "nonce", "key_sha256"])
        XCTAssertEqual(object["purpose"], "model_settings_publish_key")
    }
}

@MainActor
private final class ModelSettingsFixture {
    var revision = 1, mutations = 0, signatures = 0
    var failedActivation = false, failSecondPage = false, conflict = false, expired = false, undoNeedsKey = false, loseReceipt = false
    var catalogStatus = "available", probeStatus = "passed", probeDraftID = "draft", deviceClass: String
    var changeOnWatch = false
    var voiceVersions = false
    var quarantinedHistory = false
    var quarantine: [String: Any] {
        ["status": "quarantined", "blocked": false, "object_count": 1,
         "objects": [["kind": "revision", "object_id": "0", "revision": 0,
                      "code": "MODEL_SETTINGS_PROVIDER_INVALID", "paths": "[\"/providers/0/region\"]"]]]
    }
    var operations: [String] = []
    var beforeReply: ((String) throws -> Void)?
    var signed: Data?
    var draftRequest: [String: Any] = [:]
    var macAuthorized = false
    var savedRole: [String: Any]?
    let serverKey = Curve25519.KeyAgreement.PrivateKey()
    let hash = String(repeating: "a", count: 64)
    lazy var model = AssistantModelSettingsModel(sender: { [unowned self] bytes, id, _ in try self.reply(bytes, id: id) },
        signer: { [unowned self] bytes, _ in self.signatures += 1; self.signed = bytes; return Data([1, 2, 3]) })
    init(deviceClass: String = "iphone") { self.deviceClass = deviceClass }
    func role(model: String) -> ModelSettingsRole {
        ModelSettingsRole(id: "brain", profile: "owner", provider_ref: "provider", model_id: model, activation_boundary: "brain_idle")
    }
    func attach() {
        model.receive(.attached(CentralTransportBinding(sessionID: "session", deviceID: "device", connectionEpoch: "epoch",
            expectedGatewayIdentity: "gateway", maxPacketBytes: 12288, deviceClass: deviceClass)))
    }
    func load() async {
        attach()
        await model.refresh()
        for _ in 0..<20 { await Task.yield(); if !model.busy { break } }
    }
    func settle() async { for _ in 0..<100 { await Task.yield() } }
    func state(desired: Int, environment: String = "fixture", session: String = "session") throws -> CentralTextPacket {
        try AssistantCentralTextWire.decode(JSONSerialization.data(withJSONObject: [
            "schema_version": "paios.central.text-envelope.v1", "operation": "model_settings_state", "session_id": session,
            "state": ["environment_id": environment, "desired": desired,
                "groups": ["brain": ["desired": desired, "effective": 1, "status": "pending", "error": NSNull()]]]]))
    }
    func receipt() throws -> CentralTextPacket {
        try AssistantCentralTextWire.decode(JSONSerialization.data(withJSONObject: [
            "schema_version": "paios.central.text-envelope.v1", "operation": "model_settings_receipt",
            "session_id": "session", "control_id": "unrelated", "ok": true, "result": [:]]))
    }
    func reply(_ bytes: Data, id: String) throws -> CentralTextPacket {
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: bytes) as? [String: Any])
        let operation = try XCTUnwrap(object["operation"] as? String); operations.append(operation)
        try beforeReply?(operation)
        let request = object["request"] as? [String: Any] ?? [:]
        var result: [String: Any] = [:], error: String?
        switch operation {
        case "model_settings_read":
            let frozen = request["draft_id"] != nil, offset = request["offset"] as? Int ?? 0
            if frozen && offset == 1 && failSecondPage { error = "MODEL_SETTINGS_DRAFT_UNKNOWN"; break }
            let defaultProvider: [String: Any] = ["id": "provider", "display_name": "Fixture", "wire_protocol": "chat_completions",
                "base_url": "https://fixture.example/v1", "credential_ref": "credential"]
            let requestedProviders = draftRequest["providers"] as? [[String: Any]]
            let provider = frozen ? requestedProviders?.first ?? defaultProvider : defaultProvider
            let requestedRoles = draftRequest["roles"] as? [[String: Any]]
            let role: Any = try savedRole.map { $0 as Any } ?? AssistantModelSettingsWire.object(self.role(model: "original-model"))
            result = ["environment_id": "fixture", "revision": frozen ? revision + 1 : request["revision"] as? Int ?? revision, "desired": revision,
                "groups": ["brain": ["desired": revision, "effective": 1, "status": failedActivation ? "failed" : revision == 1 ? "effective" : "pending", "error": NSNull()]],
                "usage": ["local_date": "2026-10-24", "attempts": 1, "known_cny": 11, "estimated_cny": 2,
                    "unknown_attempts": 1, "foreign_currency_attempts": 0, "subscription_remaining": "套餐余量未知",
                    "threshold_cny": 10, "owner_reserve_cny": 1, "pause_on_limit": true, "paused": true, "resumed_local_date": NSNull()],
                "items": offset == 0 ? [["kind": "provider", "value": provider]] : [["kind": "role", "value": frozen ? requestedRoles?.first ?? role : role]],
                "next_offset": offset == 0 ? 1 : NSNull()]
            if frozen, let value = offset == 0 ? draftRequest["provider"] : draftRequest["role"] {
                var items = result["items"] as? [[String: Any]] ?? []
                items.append(["kind": offset == 0 ? "provider" : "role", "value": value]); result["items"] = items
            }
            if voiceVersions && offset == 1 {
                var items = result["items"] as? [[String: Any]] ?? []
                let current = request["revision"] as? Int == 1
                items.append(["kind": "role", "value": ["id": "call.qwen", "profile": "owner", "provider_ref": "provider",
                    "model_id": current ? "voice-old" : "voice-new", "parameters": ["voice": "fixture"],
                    "ordered_fallbacks": [], "activation_boundary": "brain_idle"]])
                result["items"] = items
            }
            if frozen { result["draft"] = ["draft_id": "draft", "action": draftRequest["action"] ?? "commit", "payload": draftRequest] }
            if quarantinedHistory { result["integrity"] = quarantine }
        case "model_settings_draft", "model_settings_set_key":
            if operation == "model_settings_set_key", request["draft_id"] != nil { mutations += 1; revision += 1; break }
            if request["action"] as? String == "undo" && undoNeedsKey { error = "MODEL_SETTINGS_KEY_REENTRY_REQUIRED"; break }
            draftRequest = request
            if operation == "model_settings_set_key" { draftRequest.removeValue(forKey: "key"); draftRequest["action"] = "set_key" }
            result = ["draft_id": "draft", "action": draftRequest["action"] ?? "commit", "expected_revision": revision,
                "change_sha256": hash, "expires_at_ms": Date().addingTimeInterval(240).timeIntervalSince1970 * 1000, "principal_id": "owner"]
            if operation == "model_settings_set_key" {
                result["preview"] = ["key": ["credential_ref": request["credential_ref"]!, "configured": true, "last4": "1234"]]
            }
        case "model_settings_key_challenge":
            result = ["nonce": String(repeating: "A", count: 43), "expires_in_ms": 120000,
                "server_public_key_b64": serverKey.publicKey.rawRepresentation.base64EncodedString(),
                "algorithm": "X25519-HKDF-SHA256-HMAC-SHA256"]
        case "model_settings_publish_key":
            macAuthorized = true
        case "model_settings_challenge":
            if deviceClass == "mac" && !macAuthorized { error = "MODEL_SETTINGS_MAC_UNAUTHORIZED" }
            else { result = ["nonce": String(repeating: "A", count: 43), "expires_in_ms": 120000] }
        case "model_settings_watch":
            if changeOnWatch { revision = 2; changeOnWatch = false }
            result = ["environment_id": "fixture", "desired": revision,
                "groups": ["brain": ["desired": revision, "effective": 1, "status": failedActivation ? "failed" : revision == 1 ? "effective" : "pending", "error": NSNull()]]]
            result["client_models"] = ["semantics": "committed_startup_snapshot", "revision": revision,
                "roles": [["role": "client.apple.wakeword", "model_id": "fixture-installed-bundle", "enabled": true]]]
            if quarantinedHistory { result["integrity"] = quarantine }
        case "model_settings_test":
            result = ["status": probeStatus, "draft_id": probeDraftID, "change_sha256": hash]
        case "model_settings_catalog":
            let offset = request["offset"] as? Int ?? 0
            result = ["draft_id": "draft", "change_sha256": hash, "provider_ref": "provider", "credential_ref": "credential",
                "credential_version": 1, "status": catalogStatus, "source": catalogStatus == "available" ? "configured" : "provider_models_api",
                "fetched_at": "2026-10-24T12:00:00.000Z", "models": catalogStatus == "available" ? [["id": "model-\(offset)",
                    "source": "configured", "purpose": "text", "reasoning_efforts": ["low", "high"]]] : [],
                "message": catalogStatus == "unavailable" ? "服务商未提供模型列表，可填写模型 ID" : NSNull(),
                "safe_error": catalogStatus == "failed" ? "MODEL_SETTINGS_PROBE_FAILED" : NSNull(),
                "next_offset": catalogStatus == "available" && offset == 0 ? 1 : NSNull()]
        case "model_settings_commit", "model_settings_resume", "model_settings_pause":
            if expired { error = "MODEL_SETTINGS_DRAFT_EXPIRED" }
            else if conflict { revision = 3; error = "MODEL_SETTINGS_REVISION_CONFLICT" }
            else {
                mutations += 1; revision += 1
                if let roles = draftRequest["roles"] as? [[String: Any]], let role = roles.first { savedRole = role }
                if loseReceipt { throw AssistantPaymentChannelError.timeout }
            }
        default: break
        }
        var body: [String: Any] = ["schema_version": "paios.central.text-envelope.v1", "operation": "model_settings_receipt",
            "session_id": "session", "control_id": id, "ok": error == nil]
        if let error { body["error_code"] = error } else { body["result"] = result }
        return try AssistantCentralTextWire.decode(JSONSerialization.data(withJSONObject: body))
    }
}
