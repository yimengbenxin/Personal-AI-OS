import Combine
import Foundation
import ServiceManagement

protocol DesktopLoginService {
    var status: SMAppService.Status { get }
    func register() throws
    func unregister() throws
}

extension SMAppService: DesktopLoginService {}

@MainActor final class DesktopLoginItem: ObservableObject {
    private let service: any DesktopLoginService
    private let defaults: UserDefaults
    private static let preference = "desktop.openAtLogin"
    @Published private(set) var enabled: Bool
    @Published private(set) var status: SMAppService.Status
    @Published private(set) var error: String?

    var message: String? {
        if let error { return error }
        if enabled && status != .enabled { return "登录时打开尚未生效，请在系统设置的登录项中允许依米。" }
        if !enabled && (status == .enabled || status == .requiresApproval) { return "登录时打开尚未关闭，请检查系统设置的登录项。" }
        return nil
    }

    init(service: any DesktopLoginService = SMAppService.mainApp, defaults: UserDefaults = .standard) {
        self.service = service; self.defaults = defaults; status = service.status
        enabled = defaults.object(forKey: Self.preference) as? Bool ?? true
    }

    func start() {
        guard enabled, status != .enabled, status != .requiresApproval else { return }
        apply(true)
    }

    func setEnabled(_ value: Bool) {
        defaults.set(value, forKey: Self.preference); enabled = value
        if value ? (status == .enabled || status == .requiresApproval) : (status == .notRegistered || status == .notFound) {
            error = nil; return
        }
        apply(value)
    }

    func refresh() {
        let current = service.status
        if status != current { status = current; error = nil }
    }

    private func apply(_ value: Bool) {
        do {
            if value { try service.register() } else { try service.unregister() }
            refresh()
            error = nil
        } catch {
            refresh()
            self.error = "无法\(value ? "开启" : "关闭")登录时打开依米：\(error.localizedDescription)"
        }
    }
}
