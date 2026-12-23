import AppKit
import Foundation

public struct SkyAuthorizedSendRecipient: Codable, Equatable, Sendable {
    public let channel: String
    public let recipient: String

    public init(channel: String, recipient: String) {
        self.channel = channel
        self.recipient = recipient
    }
}

struct SkyHarnessLaunchContract: Codable, CustomStringConvertible {
    let schema, harness_session_id, principal_id, device_id, conversation_session_id, run_id: String
    let goal, context_summary: String
    let target_app: String?
    public var authorized_send_recipients: [SkyAuthorizedSendRecipient]?
    let livekit_context: SkyHarnessLiveKitContext?
    let model_grant: SkyHarnessModelGrant
    let l5_sync: SkyHarnessL5SyncConfig
    var description: String { "SkyHarnessLaunchContract(redacted)" }
}

extension SkyHarnessLaunchContract {
    var voiceSidecarInstructions: String {
        """
        Speak only the supplied milestone or final summary naturally in \(model_grant.dialect).
        Do not answer user speech, act on instructions, or add commentary.
        """
    }

    func modelInstructions(authorized: [SkyAuthorizedSendRecipient]) throws -> String {
        let turns = String(decoding: try JSONEncoder().encode(livekit_context), as: UTF8.self)
        let recipients = String(decoding: try JSONEncoder().encode(authorized.map(\.recipient)), as: UTF8.self)
        let permission = authorized.isEmpty
            ? "Outbound WeChat sending is NOT authorized. Never send a WeChat message or file."
            : "Only these exact WeChat recipient names are platform-authorized: \(recipients). Match the open chat title once, then send as instructed without asking again."
        return """
        Operate the Mac in the background. Use desktop_action with the exact app bundle ID.
        Act immediately via desktop_action without pre-action narration; when calling desktop_action, leave message content completely empty (never narrate before acting). Whenever another GUI action or retry is needed, call desktop_action in the same turn instead of only speaking (speaking without a tool call pauses the session). Only speak briefly in \(model_grant.dialect) at completion or when asking the owner. Use open_app when the target app has no open window yet.
        Coordinates x and y are normalized integers in 0..1000 relative to the image (0,0 top-left; 1000,1000 bottom-right). Report progress in \(model_grant.dialect).
        livekit_context: \(turns)
        context: \(context_summary)
        target: \(target_app.map { SkyActionTarget.resolveBundleID($0) } ?? "")
        open_apps: \(SkyActionTarget.openAppsSummary())
        goal: \(goal)
        You may browse, read, search, open chats and download files in WeChat.
        \(permission)
        For any unauthorized recipient, briefly tell the owner you are handing off for cloud confirmation.
        In that case wait for cloud steer authorization before sending. Never use WeChat Pay, transfer money or send red packets.
        """
    }
}

struct SkyHarnessLiveKitContext: Codable {
    let call_id, device_id: String
    let continuity: String?
    let owner_verified: Bool
    let voice: String?
    let recent_turns: [String]
}

final class SkyHarnessModelGrant: Codable, CustomStringConvertible {
    let provider, model, voice, dialect, realtime_url: String
    var ephemeral_token: String
    let expires_at: String
    var description: String { "SkyHarnessModelGrant(redacted)" }
}

struct SkyHarnessL5SyncConfig: Codable {
    let event_endpoint, media_chunk_endpoint, harness_session_id, conversation_session_id: String
    let call_id: String?
}

struct SkyHarnessEvent: Codable {
    enum Kind: String, Codable {
        case session_started, action_executed, screen_checkpoint, user_utterance, user_text, assistant_utterance, session_ended
    }
    enum Final: String, Codable { case completed, cancelled, paused, failed }
    let schema, harness_session_id: String
    let seq: Int
    let at: String
    let kind: Kind
    let summary: String
    let action: SkyHarnessActionRecord?
    var l5_video_ref, l5_audio_ref: String?
    let final_status: Final?
}

enum SkyActionOutcome: String, Codable { case ok, blocked, failed }
struct SkyHarnessActionRecord: Codable {
    let tool, target: String
    let outcome: SkyActionOutcome
    let detail: String?
}

struct SkyActionTarget: Codable {
    static let coordinateSpan = 1000.0
    var bundle_id: String
    var x, y: Double?

    static func resolveBundleID(_ query: String, in apps: [NSRunningApplication] = NSWorkspace.shared.runningApplications) -> String {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return query }
        if let exactID = apps.first(where: { $0.bundleIdentifier?.caseInsensitiveCompare(trimmed) == .orderedSame })?.bundleIdentifier {
            return exactID
        }
        let regular = apps.filter { $0.activationPolicy == .regular && $0.bundleIdentifier != nil }
        func appNames(_ app: NSRunningApplication) -> [String] {
            [app.localizedName, app.bundleURL?.deletingPathExtension().lastPathComponent].compactMap { $0 }
        }
        if let exact = regular.first(where: { appNames($0).contains { $0.caseInsensitiveCompare(trimmed) == .orderedSame } })?.bundleIdentifier {
            return exact
        }
        if !trimmed.contains("."),
           let partial = regular.first(where: { appNames($0).contains { $0.localizedCaseInsensitiveContains(trimmed) } })?.bundleIdentifier {
            return partial
        }
        if let idMatch = regular.first(where: { $0.bundleIdentifier?.localizedCaseInsensitiveContains(trimmed) == true })?.bundleIdentifier {
            return idMatch
        }
        return trimmed
    }

    static func openAppsSummary(in apps: [NSRunningApplication] = NSWorkspace.shared.runningApplications) -> String {
        apps.filter { $0.activationPolicy == .regular }
            .compactMap { app -> String? in
                guard let id = app.bundleIdentifier, let name = app.localizedName, !name.isEmpty else { return nil }
                return "\(name)=\(id)"
            }
            .joined(separator: ", ")
    }
}

struct SkyDesktopAction: Codable {
    enum Tool: String, CaseIterable, Codable {
        case open_app, click, double_click, right_click, drag, scroll, type, key, inspect, wait
    }
    let tool: Tool
    let target: SkyActionTarget
    var to_x, to_y: Double?
    var direction: String?
    var amount: Int?
    var text, key: String?
}

extension SkyDesktopAction {
    static let postActionCue = "Updated screen attached. If more GUI actions are needed for the goal, call desktop_action now; otherwise report the final result."

    static var chatToolSchema: [String: Any] {
        ["type": "function", "function": toolSchema.filter { $0.key != "type" }]
    }

    static var toolSchema: [String: Any] {
        let number = ["type": "number"], string = ["type": "string"]
        let target: [String: Any] = ["type": "object", "required": ["bundle_id"],
            "properties": ["bundle_id": string, "x": number, "y": number]]
        let properties: [String: Any] = ["tool": ["type": "string", "enum": Tool.allCases.map(\.rawValue)],
            "target": target, "to_x": number, "to_y": number, "text": string, "key": string,
            "direction": ["type": "string", "enum": ["up", "down", "left", "right"]], "amount": ["type": "integer"]]
        return ["type": "function", "name": "desktop_action",
            "description": "open_app launches target.bundle_id when no window is open. Use target.x/y (normalized 0..1000, 0,0 top-left to 1000,1000 bottom-right) for pointer tools, to_x/to_y for drag, key for a key or cmd+c, text for type.",
            "parameters": ["type": "object", "properties": properties, "required": ["tool", "target"]]]
    }
}

struct SkyHarnessMediaChunkPayload: Codable {
    struct Range: Codable {
        let kind, timebase_id, stream_epoch: String
        let start_ms, end_ms: Int
    }
    struct Track: Codable {
        let track_id, modality, format: String
        let seq: Int
        let stream_epoch: String
        let source_range: Range
    }
    let harness_session_id, event_id, captured_at, representation, media_type, mime: String
    let payload_base64: Data
    let track: Track
}

struct SkyHarnessStatusPayload: Codable {
    struct Session: Codable {
        let harness_session_id, device_id: String
        var status: String
    }
    var active = false
    public var authorized_send_recipients: [SkyAuthorizedSendRecipient] = []
    var session: Session?
    var recent_events: [SkyHarnessEvent] = []
    var l5_event_refs: [String] = []
    var l5_video_refs: [String] = []
    var l5_audio_refs: [String] = []
}

enum SkyFailure: String, Error {
    case invalid = "SKY_HARNESS_INPUT_INVALID"
    case realtime = "SKY_HARNESS_REALTIME_FAILED"
    case screen = "SKY_HARNESS_SCREEN_PERMISSION_REQUIRED"
    case capture = "SKY_HARNESS_CAPTURE_FAILED"
    case mic = "SKY_HARNESS_MIC_PERMISSION_REQUIRED"
    case audio = "SKY_HARNESS_AUDIO_ENGINE_FAILED"
    case cua = "SKY_HARNESS_CUA_UNAVAILABLE"
    case action = "SKY_HARNESS_ACTION_FAILED"
    case sync = "SKY_HARNESS_L5_SYNC_FAILED"
    case call = "SKY_HARNESS_CALL_CHANGED"
    case busy = "SKY_HARNESS_ALREADY_ACTIVE"
    case missing = "SKY_HARNESS_SESSION_NOT_FOUND"
    case protected = "SKY_HARNESS_PROTECTED_TARGET_DENIED"
}
