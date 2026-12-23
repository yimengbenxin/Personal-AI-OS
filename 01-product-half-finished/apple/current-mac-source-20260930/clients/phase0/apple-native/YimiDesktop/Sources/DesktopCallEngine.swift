import Foundation
import LiveKit

enum DesktopCallError: LocalizedError, Equatable {
    case avatarQuoteRequired
    var errorDescription: String? { "收费信息未取得或已变化，请重新确认。数字人保持关闭。" }
}

/// Desktop controls share the iPhone coordinator's call, media holders and turn fences.
/// No call state or transport is retained here.
@MainActor
final class DesktopCallEngine {
    let coordinator: AssistantSessionCoordinator

    let silentAudioMode: Bool

    init(coordinator: AssistantSessionCoordinator, silentAudioMode: Bool = false) {
        self.coordinator = coordinator
        self.silentAudioMode = silentAudioMode
    }

    /// Video means the owner's camera. Vidu remains an independent, explicitly selected output.
    @discardableResult
    func start(video: Bool) async throws -> Bool {
        // LiveKit's default capture requests platform AEC and noise suppression on macOS too.
        try AudioManager.shared.setPlatformVoiceProcessingAllowed(!silentAudioMode)
        return try await coordinator.startCall(video: false, camera: video,
                                               startIntent: AssistantStartIntent(userInitiated: true), location: nil)
    }

    func setCamera(_ enabled: Bool) async throws {
        try await coordinator.setCallCamera(enabled)
    }

    func setMuted(_ muted: Bool) async throws {
        if muted { await coordinator.releaseMedia(.microphone, for: .call) }
        else { try await coordinator.acquireMedia(.microphone, for: .call) }
    }

    func setAvatar(_ enabled: Bool, confirmedQuote: AssistantAvatarPrice? = nil) async throws {
        guard !enabled || confirmedQuote != nil else { throw DesktopCallError.avatarQuoteRequired }
        try await coordinator.setCallAvatar(enabled, quote: confirmedQuote)
    }

    func setConversationMode(_ mode: CallConversationMode) async throws {
        try await coordinator.setCallConversationMode(mode)
    }

    func resendConversationMode() async throws {
        try await coordinator.resendCallConversationMode()
    }

    func retryThinking() async throws {
        try await coordinator.retryCallThinking()
    }

    func end() async throws { try await coordinator.endCall(reason: "button") }

    @discardableResult
    func stop() async -> AssistantRemoteStopResult {
        await coordinator.stop(reasonCode: "user_stop")
    }
}
