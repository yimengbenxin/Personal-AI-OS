import AVFoundation
import Combine
import UserNotifications

@MainActor final class DesktopPermissions: ObservableObject {
    struct Status: Equatable {
        var microphone = "用到时再问", camera = "用到时再问", notifications = "用到时再问"
    }
    @Published private(set) var status = Status()
    private var refreshing = false

    func refresh() async {
        guard !refreshing else { return }
        refreshing = true
        defer { refreshing = false }
        func capture(_ type: AVMediaType) -> String {
            switch AVCaptureDevice.authorizationStatus(for: type) {
            case .authorized: return "已允许"
            case .denied, .restricted: return "未允许"
            default: return "用到时再问"
            }
        }
        let microphone = capture(.audio), camera = capture(.video)
        let authorization = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
        let notifications = authorization == .authorized || authorization == .provisional ? "已允许" : authorization == .notDetermined ? "用到时再问" : "未允许"
        let next = Status(microphone: microphone, camera: camera, notifications: notifications)
        if next != status { status = next }
    }
}
