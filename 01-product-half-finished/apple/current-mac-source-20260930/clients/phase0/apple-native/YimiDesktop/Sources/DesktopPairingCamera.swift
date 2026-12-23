import Foundation

// Core's permission coordinator uses the same public AVFoundation API on macOS.
typealias DesktopMediaPermissionProvider = MediaPermissionCoordinator

@MainActor
final class DesktopLocationProvider: AssistantLocationProviding {
    func authorizationStatus() -> AssistantPermissionStatus { .unavailable }
    func cachedFixAgeMilliseconds() -> Int? { nil }
    func requestWhenInUseAuthorization(userInitiated: Bool) async throws -> AssistantPermissionStatus { .unavailable }
    func requestOneShot(userInitiated: Bool) async throws -> AssistantLocationObservation { throw AssistantLocationError.unavailable(.failed) }
}
