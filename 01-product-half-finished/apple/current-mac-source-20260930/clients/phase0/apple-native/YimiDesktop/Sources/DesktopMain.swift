import AppKit
import KeyboardShortcuts
import LiveKit
import SwiftUI


@MainActor final class DesktopBoot: ObservableObject {
    static weak var sharedModel: DesktopAppModel?
    static weak var sharedDelegate: DesktopApplicationDelegate?
    let model: DesktopAppModel?
    let error: String?
    let silentTestConfig = DesktopSilentTestConfig.fromArguments()
    private(set) var harness: DesktopSilentTestHarness?
    init() {
        LiveKitSDK.disableLogging()
        let unlock = UserDefaults.standard.bool(forKey: "desktop.voiceOwnerUnlock")
        if let config = silentTestConfig {
            var log: SilentTestEvents?
            do {
                let events = try SilentTestEvents(config: config)
                log = events
                if DesktopSilentTestHarness.hasOtherRunningInstance() {
                    events.append(["event": "error", "ok": false, "error_code": "DAILY_INSTANCE_RUNNING",
                                   "message": "Another 依米.app instance is already running; stop it before starting silent test mode."])
                    exit(2)
                }
                try config.prepare(config.store)
                let bridge = DesktopSilentAudioBridge(outDir: config.outDir) { events.append($0) }
                bridge.install()
                let model = try DesktopAppModel(storeURL: config.store, ownerUnlockEnabled: unlock,
                                                hostSideServicesEnabled: false, silentAudioBridge: bridge)
                let harness = DesktopSilentTestHarness(config: config, model: model, bridge: bridge) { exit(0) }
                try harness.start()
                self.harness = harness
                self.model = model; error = nil
                Task { await model.activate() }
                return
            } catch {
                log?.append(["event": "error", "ok": false, "error_code": "START_FAILED", "message": error.localizedDescription])
                exit(1)
            }
        }
        do {
            let model = try DesktopAppModel(ownerUnlockEnabled: unlock)
            self.model = model; error = nil
            Self.sharedModel = model
            Self.sharedDelegate?.bind(model)
            model.loginItem.start()
            Task { await model.permissions.refresh() }
            Task { await model.activate() }
        }
        catch { model = nil; self.error = DesktopUserFacingError.message(error) }
    }
}

// SceneBuilder accepts availability checks only. Choose the scene tree before SwiftUI launches.
@main enum DesktopEntry {
    @MainActor static func main() {
        // A disconnected socket must fail the write, not terminate the app.
        signal(SIGPIPE, SIG_IGN)
        if DesktopSilentTestConfig.fromArguments() != nil { SilentDesktop.main() }
        else { YimiDesktop.main() }
    }
}

private struct SilentDesktop: App {
    @NSApplicationDelegateAdaptor(DesktopApplicationDelegate.self) private var delegate
    var body: some Scene { Settings { EmptyView() } }
}

struct YimiDesktop: App {
    @NSApplicationDelegateAdaptor(DesktopApplicationDelegate.self) private var delegate
    @StateObject private var boot = DesktopBoot()
    @AppStorage("desktop.showMenuBar") private var showMenuBar = true
    @AppStorage("desktop.onboardingComplete") private var onboardingComplete = false
    var body: some Scene {
        Window("依米", id: "chat") {
            root { model in
                if (!onboardingComplete || model.pairing == nil), let pairing = model.pairingController { DesktopOnboardingView(model: model, pairing: pairing, initialStep: model.pairing == nil ? 0 : 2) }
                else { DesktopChatView(model: model) }
            }
            .onOpenURL { url in
                if delegate.openWindowURL(url) { return }
                if url.scheme == "yimi-phone", url.host == "open", let model = boot.model, let phone = model.androidHost {
                    Task {
                        do {
                            if phone.hasShownLoginPhone { try await phone.showPhone() }
                            else { try await phone.showLoginPhone() }
                        } catch { model.error = DesktopUserFacingError.message(error) }
                    }
                }
            }
            .handlesExternalEvents(preferring: ["yimi-desktop://open/chat", "yimi-phone://"], allowing: [])
        }.defaultSize(width: 440, height: 660)
        .handlesExternalEvents(matching: ["yimi-desktop://open/chat", "yimi-phone://"])
        .commands {
            DesktopChatTextCommands()
            CommandMenu("依米") {
                Button("和依米通话…") { delegate.open("call") }
                    .accessibilityIdentifier("mac.call.open.command")
                Button("和依米说话…") { delegate.open("chat") }.disabled(boot.model?.connected != true)
                    .globalKeyboardShortcut(.holdToTalk)
                Button(boot.model?.pause.paused == true ? "继续让依米操作电脑" : "暂停依米操作电脑") {
                    Task { await boot.model?.togglePause() }
                }.globalKeyboardShortcut(.pauseDesktop)
            }
            CommandGroup(replacing: .appSettings) { Button("设置…") { delegate.open("settings") }.keyboardShortcut(",") }
            CommandGroup(after: .windowArrangement) {
                Button("打开依米") { delegate.open("chat") }.keyboardShortcut("o")
                Button("活动与确认") { delegate.open("activity") }.keyboardShortcut("l")
            }
        }
        Window("活动与确认", id: "activity") { root { DesktopActivityView(model: $0) } }.defaultSize(width: 650, height: 650)
        Window("依米 · 通话", id: "call") {
            root { DesktopCallView(model: $0) }
        }.defaultSize(width: 560, height: 640)
        Window("设置", id: "settings") { root { DesktopSettingsView(model: $0) } }.windowResizability(.contentSize)
        Window("首次设置", id: "pairing") {
            root { model in if let pairing = model.pairingController { DesktopOnboardingView(model: model, pairing: pairing) } }
        }.defaultSize(width: 600, height: 560)
        // macOS 26 re-reports the status item's visibility on every scene update; writing that
        // unchanged value back to the defaults re-renders the app and spins the main thread.
        MenuBarExtra(isInserted: Binding(get: { showMenuBar }, set: { if $0 != showMenuBar { showMenuBar = $0 } })) {
            if let model = boot.model { DesktopMenuContents(model: model) }
            else { Text(boot.error ?? "未连接"); Button("退出依米") { NSApp.terminate(nil) } }
        } label: {
            DesktopMenuBarLabel(model: boot.model, delegate: delegate)
        }.menuBarExtraStyle(.menu)
    }
    @ViewBuilder private func root<Content: View>(@ViewBuilder content: @escaping (DesktopAppModel) -> Content) -> some View {
        if let model = boot.model {
            DesktopWindowRoot(model: model, delegate: delegate, content: content(model))
        } else {
            VStack(spacing: 16) { Text("依米未能启动").font(.headline); Text(boot.error ?? "").textSelection(.enabled) }.padding(30)
        }
    }
}

private struct DesktopMenuBarLabel: View {
    let model: DesktopAppModel?
    let delegate: DesktopApplicationDelegate
    @Environment(\.openWindow) private var openWindow
    var body: some View {
        Group {
            if let model { DesktopStatusIcon(model: model) }
            else { Image(systemName: "circle.slash") }
        }.onAppear {
            if let model { delegate.bind(model) }
            delegate.openWindow = { openWindow(id: $0) }
        }
    }
}

private struct DesktopWindowRoot<Content: View>: View {
    @ObservedObject var model: DesktopAppModel
    let delegate: DesktopApplicationDelegate
    let content: Content
    @Environment(\.openWindow) private var openWindow
    @AppStorage("desktop.showMenuBar") private var showMenuBar = true
    var body: some View {
        content.onAppear {
            delegate.bind(model); delegate.openWindow = { openWindow(id: $0) }
            delegate.updatePolicy(showMenuBar: showMenuBar)
        }.onChange(of: showMenuBar) { _, value in delegate.updatePolicy(showMenuBar: value) }
    }
}

@MainActor final class DesktopApplicationDelegate: NSObject, NSApplicationDelegate {
    weak var model: DesktopAppModel?
    private(set) var voice: DesktopVoicePanel?
    func bind(_ model: DesktopAppModel) {
        self.model = model
        if voice == nil { voice = DesktopVoicePanel(model: model) }
    }
    var openWindow: (String) -> Void = { _ in }
    var activate: () -> Void = { NSApp.activate(ignoringOtherApps: true) }
    func open(_ id: String, activate shouldActivate: Bool = true) {
        openWindow(id)
        if shouldActivate { activate() }
    }
    func openWindowURL(_ url: URL) -> Bool {
        guard url.scheme == "yimi-desktop", url.host == "open", url.path == "/chat" else { return false }
        open("chat", activate: false)
        return true
    }
    private var observers: [NSObjectProtocol] = []
    private var silentBoot: DesktopBoot?
    private var termination: DispatchSourceSignal?
    func applicationDidFinishLaunching(_ notification: Notification) {
        if DesktopSilentTestConfig.fromArguments() != nil {
            NSApp.setActivationPolicy(.prohibited)
            silentBoot = DesktopBoot()
            signal(SIGTERM, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
            source.setEventHandler { NSApp.terminate(nil) }
            source.resume()
            termination = source
            return
        }
        DesktopBoot.sharedDelegate = self
        if let model = DesktopBoot.sharedModel {
            bind(model)
        }
        KeyboardShortcuts.onKeyDown(for: .holdToTalk) { [weak self] in self?.voice?.keyDown() }
        KeyboardShortcuts.onKeyUp(for: .holdToTalk) { [weak self] in self?.voice?.keyUp() }
        KeyboardShortcuts.onKeyDown(for: .pauseDesktop) { [weak self] in Task { await self?.model?.togglePause() } }
        observers.append(NotificationCenter.default.addObserver(forName: Notification.Name("desktop.openChat"), object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in self?.open("chat") }
        })
        for name in [NSWindow.didBecomeMainNotification, NSWindow.didBecomeKeyNotification,
                     NSWindow.didMiniaturizeNotification, NSWindow.didDeminiaturizeNotification, NSWindow.willCloseNotification] {
            observers.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] notification in
                let closingWindow = notification.name == NSWindow.willCloseNotification ? notification.object as? NSWindow : nil
                DispatchQueue.main.async {
                    if notification.name == NSWindow.didBecomeKeyNotification, (notification.object as? NSWindow)?.title == "依米" { Task { await self?.model?.shownTimeline() } }
                    self?.updatePolicy(showMenuBar: UserDefaults.standard.object(forKey: "desktop.showMenuBar") as? Bool ?? true, excluding: closingWindow)
                }
            })
        }
    }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }
    func applicationDidBecomeActive(_ notification: Notification) {
        guard DesktopSilentTestConfig.fromArguments() == nil else { return }
        Task {
            await model?.setAppActive(true)
            await model?.permissions.refresh()
            await model?.shownTimeline()
        }
    }
    func applicationDidResignActive(_ notification: Notification) {
        guard DesktopSilentTestConfig.fromArguments() == nil else { return }
        Task { await model?.setAppActive(false) }
    }
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        Task {
            if let harness = silentBoot?.harness { await harness.silentShutdown() }
            else {
                do { try await model?.prepareForTermination() } catch { NSLog("Desktop shutdown: %@", error.localizedDescription) }
            }
            sender.reply(toApplicationShouldTerminate: true)
        }
        return .terminateLater
    }
    func updatePolicy(showMenuBar: Bool, excluding closingWindow: NSWindow? = nil) {
        for window in NSApp.windows where DesktopSettingsPane.allCases.map(\.rawValue).contains(window.title) || window.title == "设置" {
            window.standardWindowButton(.miniaturizeButton)?.isEnabled = false
            window.standardWindowButton(.zoomButton)?.isEnabled = false
        }
        let windowOpen = NSApp.windows.contains { $0 !== closingWindow && $0.isVisible && $0.canBecomeMain }
        NSApp.setActivationPolicy(windowOpen || !showMenuBar ? .regular : .accessory)
    }
    func applicationDockMenu(_ sender: NSApplication) -> NSMenu? {
        let menu = NSMenu()
        func add(_ title: String, action: Selector?, key: String = "", modifiers: NSEvent.ModifierFlags = .command, to parent: NSMenu? = nil) -> NSMenuItem {
            let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
            item.target = self; item.keyEquivalentModifierMask = modifiers
            (parent ?? menu).addItem(item)
            return item
        }
        let connection = model?.pause.paused == true ? "已暂停操作电脑" : model?.connectionLabel ?? "未连接"
        _ = add(connection.isEmpty ? "依米" : "依米 · " + connection, action: nil)
        for errand in model?.errands.prefix(5) ?? [] {
            let item = add(errand.title, action: nil)
            let submenu = NSMenu(); item.submenu = submenu
            _ = add(YimiErrandDisplay(app: errand.app, state: errand.state, step: errand.step, startedAt: errand.startedAt, now: Date()).detail, action: nil, to: submenu)
            let stop = add("停下", action: #selector(cancelErrand(_:)), to: submenu); stop.representedObject = errand.id
        }
        if let model, model.inFlight > 0 { _ = add("正在办 · \(model.inFlight) 项操作", action: nil) }
        if let model, !model.confirmations.isEmpty || !model.voiceConfirmations.isEmpty {
            let total = model.confirmations.count + model.voiceConfirmations.count
            let item = add("等你确认（\(total)）", action: nil)
            let submenu = NSMenu(); item.submenu = submenu
            for confirmation in model.voiceConfirmations.prefix(5) { _ = add(confirmation.text ?? "请查看确认卡", action: nil, to: submenu) }
            for confirmation in model.confirmations.prefix(5) { _ = add(confirmation.text ?? "请查看确认卡", action: nil, to: submenu) }
            _ = add("全部…", action: #selector(activity), to: submenu)
        }
        menu.addItem(.separator())
        let talk = add("和依米说话…", action: #selector(chat), key: " ", modifiers: .option)
        talk.setShortcut(for: .holdToTalk)
        talk.isEnabled = model?.connected == true
        _ = add("打开依米", action: #selector(chat), key: "o")
        _ = add("活动与确认", action: #selector(activity), key: "l")
        menu.addItem(.separator())
        let pauseItem = add(model?.pause.paused == true ? "继续让依米操作电脑" : "暂停依米操作电脑", action: #selector(pause))
        pauseItem.setShortcut(for: .pauseDesktop)
        _ = add("设置…", action: #selector(settings), key: ",")
        menu.addItem(.separator())
        _ = add("退出依米", action: #selector(quit), key: "q")
        menu.autoenablesItems = false
        for item in menu.items where item.action == nil && item.submenu == nil { item.isEnabled = false }
        return menu
    }
    @objc private func cancelErrand(_ sender: NSMenuItem) {
        guard let id = sender.representedObject as? String else { return }
        Task { await model?.cancelErrand(id) }
    }
    @objc private func quit() { NSApp.terminate(nil) }
    @objc private func chat() { open("chat") }
    @objc private func activity() { open("activity") }
    @objc private func settings() { open("settings") }
    @objc private func pause() { Task { await model?.togglePause() } }
}
