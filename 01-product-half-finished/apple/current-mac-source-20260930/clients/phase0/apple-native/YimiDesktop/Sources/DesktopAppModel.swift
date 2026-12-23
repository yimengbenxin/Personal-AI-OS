import AppKit
import Combine
import DesktopKit
import LiveKit
import UserNotifications

@MainActor final class DesktopAppModel: ObservableObject {
    @Published var connected = false
    @Published private(set) var sending = false
    @Published var connectionLabel = "未连接"
    @Published var pairing: RealtimeDevicePairing?
    @Published private(set) var unpairing = false
    var canUnpair: Bool { pairing != nil && !unpairing }
    @Published private(set) var unpairStatus: String?
    @Published var error: String?
    @Published var toolLockReason: String?
    @Published private(set) var desktopReady = false
    @Published var inFlight = 0
    @Published var pause = PauseState(reasons: [])
    @Published var timeline: [YimiItem] = []
    @Published var terminals: [CentralTerminal] = []
    @Published var confirmations: [CentralPendingConfirmation] = []
    @Published private(set) var externalCheckouts: [CentralExternalCheckout] = []
    @Published private(set) var voiceConfirmations: [CentralVoiceConfirmation] = []
    @Published private(set) var confirmingVoice = Set<String>()
    @Published private(set) var voiceConfirmationError: String?
    var canConfirmVoice: Bool { pairing?.capabilities?.contains("owner_unlock") == true || pairing?.capabilities?.contains("chat_ui") == true }
    private let authenticateOwner: @Sendable () async throws -> Void
    @Published var errands: [CentralErrand] = [] { didSet { syncAndroidErrandActivity() } }
    @Published private(set) var activities: [ActivityPresentation] = []
    @Published var auditEntries: [AuditEntry] = []
    @Published var grants: [FileGrant] = []
    @Published var folders: [AuthorizedFolder] = []
    @Published var listening = false
    let skyHarness: SkyHarnessAgent
    private let skyFloor = DesktopSkyFloor()
    @Published private(set) var callEngine: DesktopCallEngine? {
        didSet { skyFloor.engine = callEngine }
    }
    private(set) var callSnapshot: AssistantSessionSnapshot? {
        willSet {
            var previous = callSnapshot
            if let revision = newValue?.revision { previous?.revision = revision }
            if previous != newValue { objectWillChange.send() }
        }
    }
    @Published private(set) var call = CentralCall()
    var voiceStatus: AssistantVoiceStatus {
        callSnapshot?.voiceStatus ?? AssistantVoiceStatus(call: call, media: AssistantMediaSnapshot())
    }
    var voiceStatusTitle: String {
        voiceStatus.phase == .standby ? "等你唤醒 · 仅本机" : voiceStatus.title
    }
    @Published private(set) var voiceEnrollment = CentralVoiceEnrollment()
    @Published private(set) var voiceEnrollmentBusy = false
    let callPreview = AssistantVideoPreviewModel()
    @Published private(set) var screenSharing: DesktopScreenSharing?
    @Published var listeningText = ""
    @Published var voiceFeedback = "已发给依米"
    static let voiceNotSent = "语音没发出去，可在对话里重发这段文字"
    static let voiceUnconfirmed = "不确定语音是否送到，可在对话里重发这段文字"
    var presenceLabel: String {
        if !connected { return connectionLabel }
        if pause.paused { return "已暂停操作电脑" }
        if listening { return "在听你说" }
        if inFlight > 0 || !errands.isEmpty { return "正在电脑上做事" }
        if voiceConfirmations.contains(where: { $0.deadline > Date() }) { return "等你确认" }
        if !confirmations.isEmpty { return "等你确认" }
        return "在呢"
    }
    private let windowSharing: WindowSharing
    let desktop: any DesktopControl
    let composer: DesktopComposer
    let modelSettings = AssistantModelSettingsModel()
    let permissions = DesktopPermissions()
    let loginItem: DesktopLoginItem
    let payment: DesktopPaymentModel
    let makeSecureStorage: (String) -> DesktopSecureEnclaveKeyStorage
    let wechatPreview: DesktopWeChatPreview
    let pairingController: DesktopPairingController?
    private var revocationError: String?
    private var ownerSSHError: String?
    private var ownerSSH: DesktopOwnerSSH?
    private(set) var androidHost: DesktopAndroidHost?
    var sshAuditURL: URL? { ownerSSH?.auditURL }
    nonisolated private static let defaultStoreURL = FileManager.default.homeDirectoryForCurrentUser
        .appendingPathComponent("Library/Application Support/依米/desktop", isDirectory: true)
    static let wakeEnabledDefaultsKey = "desktop.wakeEnabled"
    private let wakeDefaults: UserDefaults?
    private let injectedBootstrapProvider: (any AssistantBootstrapProviding)?
    private let mediaPermissions: any MediaPermissionProviding
    let hostSideServicesEnabled: Bool
    private let silentAudioBridge: DesktopSilentAudioBridge?
    private var terminating = false
    private let storeURL: URL
    private let cacheWriter = CentralTerminalCacheWriter()
    private var cacheVersion: UInt64 = 0
    private(set) var retainedARTC: (any ARTCCallClient)?
    private(set) var retainedRoom: SystemLiveKitRoomOperator?
    private(set) var retainedRealtime: LiveKitSessionAdapter?
    var sessionRealtime: (any AssistantRealtimeTransporting)?
    private(set) var retainedCoordinator: AssistantSessionCoordinator?
    private var sessionObserversWired = false
    private var terminalCacheLoaded = false
    private var observerConnectionID: UUID?
    private var activationTask: Task<Void, Never>?
    private var pendingConnect: Task<Void, Never>?
    private(set) var hasActivated = false
    private var lastNetworkPath: AssistantNetworkPathState?
    private(set) var appActive: Bool
    /// Each coordinator numbers its own snapshots.
    var session: AssistantSessionCoordinator? {
        didSet { if session !== oldValue { snapshotRevision = 0 } }
    }
    private var transport: DesktopSessionTransport?
    private var desktopTransition: Task<Void, Never>?
    private var terminalTransition: Task<Void, Never>?
    private var terminalHistoryGeneration: UInt64 = 0
    private var bag = Set<AnyCancellable>()
    private var observation: Task<Void, Never>?
    private var networkObservation: Task<Void, Never>?
    private var paymentObservation: Task<Void, Never>?
    private var press: UInt64 = 0
    private var releasedVoicePress: UInt64 = 0
    private var backgroundVoicePress: (id: UInt64, open: Bool, realtime: any AssistantRealtimeTransporting)?
    private var autoSend = false
    /// The press window as central reports it: speech is captured only once it is `.recording`.
    @Published private(set) var lastVoicePhase: CentralVoiceTurn.Phase?
    /// The hold-to-talk turn has its outcome (sent, 没听清 or a failure), or none is running.
    var voiceSettled: Bool { !listening && !CentralVoiceTurn.activePhases.contains(lastVoicePhase ?? .idle) }
    /// The released turn's progress or unsent outcome, shown where the owner spoke (the HUD or the composer).
    var voiceNote: String? { !listening && (!voiceSettled || lastVoicePhase == .failed) ? voiceFeedback : nil }
    private var connectionInProgress = false
    private var snapshotRevision: UInt64 = 0
    private var avatarError: String?
    var conversation = CentralTerminalState()
    /// The chat renders only the newest rows; "older" first widens this window over rows already loaded.
    @Published private(set) var chatWindow = YimiChatWindow(recentRows: 30, olderStep: 30)
    var canLoadOlder: Bool { chatWindow.hides(timeline.count) || connected && conversation.hasOlderHistory && conversation.requestID == nil }
    private var lastTerminalReceiptID: String?
    private var unacknowledged: [String: CentralTextPresentation] = [:]
    private var shownTexts: [String: String] = [:]
    var outgoing: [String: AssistantPromptEnvelope] = [:]
    private(set) var central = AssistantCentralTextConsumer()
    private var connectionID = UUID()
    /// The one pending automatic retry of a failed connection. connect() still owns every attempt (connectionInProgress),
    /// so retries never overlap or supersede one; each failure waits longer, a connection resets it, a tap skips the wait.
    private(set) var reconnect: Task<Void, Never>?
    private var reconnectAttempt = 0
    private var retryAfterAttempt = false, networkChangedDuringAttempt = false
    private var connectionNotice: Task<Void, Never>?
    private var connectionFailure: String?
    /// Outbox rows that already went out again on the current connection: if it is lost too, they have failed.
    private var resent = Set<String>()
    private let sleep: @Sendable (Duration) async throws -> Void
    private let notifications: DesktopNotifications?
    private let networkMonitor: any AssistantNetworkPathMonitoring

    init(desktop: (any DesktopControl)? = nil, pairingController: DesktopPairingController? = nil,
        storeURL: URL = DesktopAppModel.defaultStoreURL,
        ownerSSH: DesktopOwnerSSH? = nil,
        loginItem: DesktopLoginItem? = nil,
        sleep: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) },
        networkMonitor: any AssistantNetworkPathMonitoring = NetworkPathMonitor(),
        ownerUnlockEnabled: Bool = false,
        hostSideServicesEnabled: Bool = true, silentAudioBridge: DesktopSilentAudioBridge? = nil,
        wakeDefaults: UserDefaults? = nil,
        workspaceNotifications: NotificationCenter? = nil,
        bootstrapProvider: (any AssistantBootstrapProviding)? = nil,
        mediaPermissions: any MediaPermissionProviding = DesktopMediaPermissionProvider(),
        authenticateOwner: @escaping @Sendable () async throws -> Void = { try await DesktopOwnerAuthentication.touchID() }) throws {
        self.hostSideServicesEnabled = hostSideServicesEnabled
        self.silentAudioBridge = silentAudioBridge
        self.wakeDefaults = wakeDefaults ?? (hostSideServicesEnabled && desktop == nil ? .standard : nil)
        self.injectedBootstrapProvider = bootstrapProvider
        self.mediaPermissions = mediaPermissions
        self.appActive = silentAudioBridge != nil || (NSApp?.isActive ?? false)
        let windowSharing = WindowSharing(); self.windowSharing = windowSharing
        self.storeURL = storeURL; self.sleep = sleep; self.networkMonitor = networkMonitor; self.authenticateOwner = authenticateOwner; self.loginItem = loginItem ?? DesktopLoginItem()
        let keyDirectory = storeURL.appendingPathComponent("secure-enclave-keys", isDirectory: true)
        let makeSecureStorage: (String) -> DesktopSecureEnclaveKeyStorage = {
            DesktopSecureEnclaveKeyStorage(deviceID: $0, directory: keyDirectory)
        }
        let makeSecureKeys: (String) -> AssistantPaymentKeys = {
            AssistantPaymentKeys(deviceID: $0, storage: makeSecureStorage($0))
        }
        self.makeSecureStorage = makeSecureStorage
        payment = DesktopPaymentModel(makeKeys: makeSecureKeys)
        self.pairingController = try pairingController ?? (desktop == nil ? DesktopPairingController(store: DesktopPairingStore(), ownerUnlockEnabled: ownerUnlockEnabled) : nil)
        let sshDirectory = storeURL.appendingPathComponent("owner-ssh")
        let cua = EmbeddedCUA(directory: sshDirectory)
        let audio: SkyAudioIOPort = silentAudioBridge?.skyAudio ?? NativeAVAudioIOAdapter()
        skyHarness = SkyHarnessAgent(cua: cua, audio: audio, floor: skyFloor) { [weak controller = self.pairingController] in
            await controller?.pairing.map { ($0.origin, $0.token) }
        }
        self.desktop = try desktop ?? Desktop(store: storeURL, resources: Bundle.main.resourceURL!,
                                              windowSharing: windowSharing, skyHarness: skyHarness)
        let usesProductionStore = storeURL.standardizedFileURL == Self.defaultStoreURL.standardizedFileURL && hostSideServicesEnabled && desktop == nil
        composer = usesProductionStore
            ? DesktopComposer(desktop: self.desktop)
            : DesktopComposer(desktop: self.desktop, attachments: storeURL.appendingPathComponent("附件", isDirectory: true))
        wechatPreview = try DesktopWeChatPreview(file: storeURL.appendingPathComponent("wechat-preview.json"))
        notifications = hostSideServicesEnabled && desktop == nil ? DesktopNotifications(isChatFront: {
            NSApp?.isActive == true && NSApp?.keyWindow?.title == "依米"
        }, openChat: { NotificationCenter.default.post(name: Notification.Name("desktop.openChat"), object: nil) }) : nil
        if hostSideServicesEnabled {
            self.ownerSSH = ownerSSH ?? (desktop == nil ? DesktopOwnerSSH(directory: sshDirectory, embedded: cua) : nil)
            androidHost = desktop == nil ? DesktopAndroidHost() : nil
            NotificationCenter.default.publisher(for: NSApplication.willTerminateNotification).sink { [weak self] _ in self?.ownerSSH?.shutdown() }.store(in: &bag)
        }
        let wakeCenter = workspaceNotifications ?? (hostSideServicesEnabled ? NSWorkspace.shared.notificationCenter : nil)
        wakeCenter?.publisher(for: NSWorkspace.didWakeNotification).sink { [weak self] _ in
            Task { @MainActor [weak self] in
                await self?.reconnectAfterNetworkOrWake(reason: "system_wake")
            }
        }.store(in: &bag)
        pairing = self.pairingController?.pairing
        if pairing != nil { connectionLabel = "" }
        restoreConversation()
        YimiAvatarStore.shared.bind(pairing.map(CentralOwnerDataIdentity.pairing))
        YimiAvatarStore.shared.$loadedVersion.dropFirst().sink { [weak self] _ in Task { @MainActor in self?.acknowledgeLoadedAppearance() } }.store(in: &bag)
        YimiAvatarStore.shared.$error.sink { [weak self] error in
            guard let self else { return }
            if let error { self.error = error }
            else if self.error == self.avatarError { self.error = nil }
            self.avatarError = error
        }.store(in: &bag)
        self.pairingController?.$pairing.dropFirst().sink { [weak self] value in
                self?.pairing = value
                YimiAvatarStore.shared.bind(value.map(CentralOwnerDataIdentity.pairing))
                self?.syncOwnerSSH()
                if value != nil { Task { await self?.connect() } }
            }.store(in: &bag)
        payment.objectWillChange.sink { [weak self] _ in self?.objectWillChange.send() }.store(in: &bag)
        modelSettings.signer = { bytes, deviceID in
            let context = try await DesktopModelSettingsIdentity.context(reason: "确认模型与密钥设置")
            defer { context.invalidate() }
            return try makeSecureKeys(deviceID).sign(bytes, role: .modelSettings, context: context)
        }
        modelSettings.clientModelsObserver = { [weak self] snapshot, binding in
            guard let self, let coordinator = self.session ?? self.retainedCoordinator else { return }
            Task { await coordinator.applyWakeModel(snapshot, binding: binding) }
        }
    }
    func setAppActive(_ active: Bool) async {
        appActive = silentAudioBridge != nil || active
        if let coordinator = session ?? retainedCoordinator {
            await coordinator.setAppActive(appActive)
        }
    }
    func activate() async {
        guard !terminating, !hasActivated else { return }
        if let activationTask {
            await activationTask.value
            return
        }
        let task = Task { @MainActor [weak self] in
            guard let self else { return }
            await self.performActivation()
            self.activationTask = nil
        }
        activationTask = task
        await task.value
    }
    private func performActivation() async {
        guard !terminating else { return }
        do {
            if let pairing, try ownerSSH?.hasPendingRevocation(pairing) == true { await clearPairing() }
        } catch { self.error = DesktopUserFacingError.message(error); return }
        guard !terminating else { return }
        hasActivated = true
        resumeRevocations()
        if hostSideServicesEnabled {
            wechatPreview.activate { [weak self] in
                let reason = self?.call.isActive == true ? "通话中，结束后继续整理" : self?.pause.reasons.contains(.manual) == true ? "已手动暂停，恢复电脑操作后继续整理" : nil
                return (self?.pairing, self?.connected == true, self?.connectionLabel.isEmpty == false, reason)
            }
        }
        if networkObservation == nil {
            networkObservation = Task { [weak self, networkMonitor] in
                for await path in networkMonitor.updates() {
                    guard let self, !self.terminating else { break }
                    let transition = NetworkPathMonitor.transition(from: self.lastNetworkPath, to: path)
                    self.lastNetworkPath = path
                    if let coordinator = self.session ?? self.retainedCoordinator {
                        await coordinator.handleNetworkPath(path)
                    }
                    guard !self.terminating, path.status == .satisfied else { continue }
                    if !self.connected {
                        if self.connectionInProgress || self.pendingConnect != nil { self.networkChangedDuringAttempt = true }
                        else if self.reconnect != nil { self.requestConnect() }
                    } else if transition == .interfaceChanged {
                        Task { @MainActor [weak self] in
                            await self?.reconnectAfterNetworkOrWake(reason: "network_interface_changed")
                        }
                    }
                }
            }
        }
        if observation == nil {
            do { try androidHost?.activate() } catch { self.error = error.localizedDescription }
            pause = await desktop.pauseState(); syncOwnerSSH()
            guard !terminating else { return }
            let events = desktop.subscribe()
            observation = Task { [weak self] in
                for await event in events {
                    guard let self, !self.terminating else { break }
                    switch event {
                    case .ready(let ready): desktopReady = ready
                    case .pause(let state): pause = state; syncOwnerSSH()
                    case .activity(let count): inFlight = count
                    case .audit: await refreshActivity()
                    case .permissionRequired(let folder): error = "这件事要先在电脑上允许依米访问“\(folder)”"
                    case .foldersChanged: await refreshFolders()
                    case .grantsChanged: grants = await desktop.grants()
                    }
                }
            }
        }
        toolLockReason = await desktop.toolLockReason()
        pause = await desktop.pauseState()
        await refreshFolders(); await refreshActivity()
        guard !terminating else { return }
        await connect()
    }
    deinit {
        pendingConnect?.cancel()
        networkObservation?.cancel()
        paymentObservation?.cancel()
    }
    private func requestConnect() {
        guard !terminating, pairing != nil, !connected else { return }
        if connectionInProgress || pendingConnect != nil {
            networkChangedDuringAttempt = true
            return
        }
        reconnect?.cancel(); reconnect = nil
        pendingConnect = Task { @MainActor [weak self] in
            self?.pendingConnect = nil
            await self?.connect()
        }
    }
    private func stopCoordinators(active: AssistantSessionCoordinator?, retained: AssistantSessionCoordinator?,
                                  reason: String, disableWake: Bool, onlyIfCanStop: Bool = false) async {
        if let active, active !== retained {
            if disableWake { try? await active.setWakeEnabled(false) }
            _ = await active.stop(reasonCode: reason)
        }
        if let retained {
            let shouldStop = onlyIfCanStop ? (await retained.snapshot().canStop) : true
            if shouldStop {
                if disableWake { try? await retained.setWakeEnabled(false) }
                _ = await retained.stop(reasonCode: reason)
            }
        }
    }
    func reconnectAfterNetworkOrWake(reason: String) async {
        guard !terminating, pairing != nil else { return }
        reconnect?.cancel(); reconnect = nil; reconnectAttempt = 0
        if connectionInProgress || pendingConnect != nil {
            networkChangedDuringAttempt = true
            return
        }
        if connected {
            observerConnectionID = nil
            connected = false
            desktopReady = false
            transport?.finish()
            await stopCoordinators(active: session, retained: retainedCoordinator,
                                   reason: reason, disableWake: false, onlyIfCanStop: true)
        }
        guard !terminating, pairing != nil else { return }
        if pairingController != nil {
            await connect()
        } else {
            scheduleReconnect()
        }
    }
    private func ensureSession(controller: DesktopPairingController) async -> (AssistantSessionCoordinator, SystemLiveKitRoomOperator) {
        let coordinator: AssistantSessionCoordinator
        let room: SystemLiveKitRoomOperator
        if let existingCoordinator = retainedCoordinator, let existingRoom = retainedRoom {
            coordinator = existingCoordinator
            room = existingRoom
        } else {
            let settings = UserDefaultsSettingsStore()
            let identity = DesktopIdentity(store: controller.store)
            let productionControl = injectedBootstrapProvider == nil ? ProductionRealtimePublicControlProvider(
                settingsStore: settings,
                credentialStore: PairedRealtimeCredentialStore(store: controller.store, identity: identity),
                canonicalBodyProvider: PairedRealtimeRequestBodyProvider(store: controller.store),
                session: controller.session,
                recipientKeyStore: controller.store
            ) : nil
            let bootstrap: any AssistantBootstrapProviding = injectedBootstrapProvider ?? productionControl!
            let encryptionProvider: any LiveKitEncryptionOptionsProviding = productionControl.map { ProductionLiveKitEncryptionOptionsProvider(control: $0) }
                ?? UnavailableLiveKitEncryptionOptionsProvider()
            let createdRoom = SystemLiveKitRoomOperator(
                encryptionProvider: encryptionProvider,
                videoTrackObserver: { [weak callPreview] update in callPreview?.update(update) },
                silentCentralVoiceOutput: silentAudioBridge.map { bridge in { @Sendable url in bridge.recordCentralVoiceFile(url) } }
            )
            let artc = retainedARTC ?? AliyunARTCCallClient(preview: callPreview)
            retainedARTC = artc
            let store = controller.store
            let createdRealtime = LiveKitSessionAdapter(roomOperator: createdRoom)
            let createdCoordinator = AssistantSessionCoordinator(
                bootstrapProvider: bootstrap,
                realtime: createdRealtime,
                mediaPermissions: mediaPermissions,
                locationService: DesktopLocationProvider(),
                receipts: AppleReceiptStore(),
                ownerDataPairing: {
                    try store.loadPairingData().map(RealtimeDevicePairing.decode)
                },
                wakeModelPairingStore: store,
                ringback: silentAudioBridge?.ringback,
                artc: artc,
                voiceIdentityAuth: "touch_id",
                authenticateVoiceIdentity: authenticateOwner,
                careIdentity: {
                    guard let current = try store.loadPairingData().map(RealtimeDevicePairing.decode) else { return nil }
                    return (CentralOwnerDataIdentity.pairing(current), current.deviceID)
                },
                microphoneMode: { [silentAudioBridge] in VoiceAudioRouteTrace.microphoneMode(prompt: $0 && silentAudioBridge == nil) }
            )
            retainedRoom = createdRoom
            retainedRealtime = createdRealtime
            retainedCoordinator = createdCoordinator
            room = createdRoom
            coordinator = createdCoordinator
        }
        if !sessionObserversWired {
            sessionObserversWired = true
            modelSettings.connect(coordinator)
            await coordinator.setObserver { [weak self] snapshot in
                Task { @MainActor in
                    guard let self, let active = self.observerConnectionID, self.connectionID == active else { return }
                    await self.accept(snapshot)
                }
            }
            await coordinator.setCentralTextObserver { [weak self] consumer in
                Task { @MainActor in
                    guard let self, let active = self.observerConnectionID, self.connectionID == active else { return }
                    await self.accept(consumer)
                }
            }
            await coordinator.setTerminalObserver { [weak self] state in
                Task { @MainActor in
                    guard let self, let active = self.observerConnectionID, self.connectionID == active else { return }
                    self.enqueueTerminal(state, connection: active)
                }
            }
        }
        if paymentObservation == nil {
            let (payments, continuation) = AsyncStream<AssistantPaymentEvent>.makeStream()
            await coordinator.paymentChannel.setObserver { continuation.yield($0) }
            paymentObservation = Task { [weak self] in
                for await event in payments {
                    guard !Task.isCancelled, let self else { return }
                    guard self.observerConnectionID != nil, self.pairing != nil else { continue }
                    self.payment.receive(event)
                    switch event {
                    case .attached: break
                    case .detached, .failed: self.externalCheckouts = []
                    case .output(let packet):
                        if packet.unsupportedPaymentWireVersion != nil {
                            self.externalCheckouts = []; self.error = "请更新依米后再使用付款"; continue
                        }
                        do {
                            guard try packet.fields.value("operation", as: String.self) == "payment_cards" else { continue }
                            let snapshot = try JSONDecoder().decode(CentralPaymentCards.self, from: packet.bytes)
                            if snapshot.complete { self.externalCheckouts = snapshot.externalCheckouts }
                        } catch { self.error = "付款信息未能读取，请重新连接" }
                    }
                }
            }
        }
        return (coordinator, room)
    }
    private func restorePersistedWakeIfNeeded(on coordinator: AssistantSessionCoordinator) async {
        guard !terminating, wakeDefaults?.bool(forKey: Self.wakeEnabledDefaultsKey) == true,
              await coordinator.presentationSnapshot().media.wakeArmed != true else { return }
        try? await coordinator.setWakeEnabled(true)
    }
    func connect() async {
        guard !terminating, !connectionInProgress else { return }
        pendingConnect?.cancel(); pendingConnect = nil
        reconnect?.cancel(); reconnect = nil
        guard !connected, let controller = pairingController, pairing != nil else { return }
        if let pairing {
            do { if try ownerSSH?.hasPendingRevocation(pairing) == true { await clearPairing(); return } }
            catch { self.error = DesktopUserFacingError.message(error); return }
        }
        guard !terminating else { return }
        let generation = UUID(); connectionID = generation; terminalHistoryGeneration = 0
        connectionInProgress = true
        showConnectionFailureAfterDelay()
        defer {
            connectionInProgress = false
            let networkChanged = networkChangedDuringAttempt; networkChangedDuringAttempt = false
            if !terminating, pairing != nil, !connected {
                if connectionID != generation || networkChanged {
                    retryAfterAttempt = false; Task { [weak self] in await self?.connect() }
                } else if retryAfterAttempt {
                    retryAfterAttempt = false; scheduleReconnect()
                }
            }
        }
        await screenSharing?.stop()
        guard connectionID == generation, !terminating else { return }
        screenSharing = nil
        beginCentralSession()
        observerConnectionID = nil
        let old = session, oldWire = transport
        transport = nil; oldWire?.finish()
        let stopped = transitionDesktop(active: false)
        do {
            await stopCoordinators(active: old, retained: retainedCoordinator,
                                   reason: "desktop_reconnect", disableWake: true, onlyIfCanStop: true)
            await stopped.value
            try await oldWire?.removeTemporaryFiles()
            guard connectionID == generation, !terminating else { return }
            let pairing = try await controller.declareCapabilities()
            guard connectionID == generation, !terminating else { return }
            if hostSideServicesEnabled {
                try await UserDefaultsSettingsStore().saveSettings(AppSettings(endpoint: pairing.origin))
            }
            guard connectionID == generation, !terminating else { return }
            let (coordinator, room) = await ensureSession(controller: controller)
            guard connectionID == generation, !terminating else { return }
            let wire = try DesktopSessionTransport(room: room, temporary: storeURL.appendingPathComponent("incoming"))
            session = coordinator; transport = wire
            await coordinator.setAppActive(appActive)
            payment.connect(coordinator, pairing: pairing, recipient: { [store = controller.store] in
                try store.loadOrCreateRecipientPrivateKey()
            })
            callEngine = DesktopCallEngine(coordinator: coordinator, silentAudioMode: silentAudioBridge != nil)
            screenSharing = DesktopScreenSharing(grant: windowSharing)
            if !terminalCacheLoaded {
                terminalCacheLoaded = true
                let cache = storeURL.appendingPathComponent("conversation.json")
                if FileManager.default.fileExists(atPath: cache.path) {
                    try await coordinator.setTerminalCache(data: Data(contentsOf: cache))
                }
            }
            await restorePersistedWakeIfNeeded(on: coordinator)
            guard connectionID == generation, !terminating else { return }
            await transitionDesktop(active: true).value
            guard connectionID == generation, !terminating else { return }
            observerConnectionID = generation
            try await coordinator.start(AssistantStartIntent(userInitiated: true))
            guard connectionID == generation, !terminating else { return }
        } catch {
            guard connectionID == generation, !terminating else { return }
            observerConnectionID = nil
            connected = false
            switch error {
            case let network as URLError where [.notConnectedToInternet, .networkConnectionLost, .timedOut,
                                                 .cannotConnectToHost, .cannotFindHost, .dnsLookupFailed].contains(network.code):
                break
            case RealtimePublicControlAdapterError.transportFailure,
                 RealtimePublicControlAdapterError.unexpectedHTTPStatus(500...599, _),
                 AssistantSessionCoordinatorError.superseded:
                break
            default:
                connectionFailure = DesktopUserFacingError.message(error)
                if !connectionLabel.isEmpty { self.error = connectionFailure }
            }
            await transitionDesktop(active: false).value
            guard connectionID == generation, !terminating else { return }
            let failedWire = transport; transport = nil; failedWire?.finish()
            do { try await failedWire?.removeTemporaryFiles() } catch { self.error = DesktopUserFacingError.message(error) }
            guard connectionID == generation, !terminating else { return }
            if (error as? RealtimePublicControlAdapterError)?.isPairingRevoked == true { await clearPairing() }
            else { scheduleReconnect() }
        }
    }
    /// One pending retry at a time, on the shared AssistantReconnectBackoff (0.5–1 s doubling to 30 s, jittered).
    private func scheduleReconnect() {
        guard !terminating, reconnect == nil else { return }
        showConnectionFailureAfterDelay()
        let delay = AssistantReconnectBackoff.delay(attempt: reconnectAttempt); reconnectAttempt += 1
        reconnect = Task { [weak self, sleep] in
            do { try await sleep(delay) } catch { return }
            guard let self, !Task.isCancelled, !self.terminating else { return }
            reconnect = nil
            if connectionInProgress { retryAfterAttempt = true; return }
            await connect()
        }
    }
    private func showConnectionFailureAfterDelay() {
        guard pairing != nil, connectionNotice == nil else { return }
        connectionLabel = ""
        connectionNotice = Task { [weak self, sleep] in
            do { try await sleep(.seconds(60)) } catch { return }
            guard let self, !connected, pairing != nil else { return }
            connectionLabel = "依米正在恢复连接，请稍等"
            if let connectionFailure { error = connectionFailure }
        }
    }
    private func reportConnectionError(_ error: Error, generation: UUID) async {
        if let failure = error as? CentralTextError, case .unavailable = failure, pairing != nil {
            let state = await session?.snapshot()
            guard connectionID == generation else { return }
            if state != .active(encryptionActive: true) {
                connectionFailure = DesktopUserFacingError.message(error)
                if !connected {
                    showConnectionFailureAfterDelay()
                    if !connectionLabel.isEmpty { self.error = connectionFailure }
                }
                return
            }
        }
        if connectionID == generation { self.error = DesktopUserFacingError.message(error) }
    }
    func accept(_ snapshot: AssistantSessionSnapshot) async {
        let generation = connectionID
        guard snapshot.revision >= snapshotRevision else { return }; snapshotRevision = snapshot.revision
        callSnapshot = snapshot
        if case .active(true) = snapshot.state {
            let attach = !connected
            // Only a new connection clears the error: any later snapshot (a microphone settling) must not wipe one.
            if attach { error = nil }
            reconnect?.cancel(); reconnect = nil; reconnectAttempt = 0
            retryAfterAttempt = false; connectionNotice?.cancel(); connectionNotice = nil; connectionFailure = nil
            if !connected { connected = true }
            let label = "已连接 · " + (pairing.flatMap { URL(string: $0.origin)?.host } ?? "")
            if connectionLabel != label { connectionLabel = label }
            let pending = outbox
            if attach, !pending.isEmpty, let session {
                resent = Set(pending.map { $0.id })
                Task { for (_, prompt) in pending where connectionID == generation { await submit(prompt, session: session) } }
            }
            if attach, let session {
                Task {
                    guard connectionID == generation, !terminating else { return }
                    await restorePersistedWakeIfNeeded(on: session)
                    _ = await acceptCurrentSnapshot(from: session, generation: generation)
                }
            }
            return
        }
        if connected { connected = false }
        if desktopReady { desktopReady = false }
        guard !terminating else { return }
        showConnectionFailureAfterDelay()
        if case .failed(let code) = snapshot.state {
            transport?.finish()
            await transitionDesktop(active: false).value
            guard connectionID == generation, snapshot.revision == snapshotRevision, !terminating else { return }
            if code == "realtime_pairing_revoked" { error = "这台电脑已解除配对" }
            if code == "realtime_pairing_revoked" { await clearPairing() }
        }
        if snapshot.state.needsFreshConnection { scheduleReconnect() }
    }
    /// Every connection starts a new source session: Core's request state never crosses it. A typed row the server
    /// never acknowledged stays in the outbox and goes out again, identical, once the next connection is active; one that
    /// already went out again on the lost connection has failed. A spoken row's outcome is unknown and its row says so.
    func beginCentralSession() {
        for (id, _) in outbox where resent.contains(id) { setDelivery(id, .failed) }
        resent = []
        backgroundVoicePress = nil
        externalCheckouts = []; payment.receive(.detached)
        central = AssistantCentralTextConsumer(); activities = []; lastVoicePhase = nil; autoSend = false
        voiceConfirmations = []; confirmingVoice = []; voiceConfirmationError = nil
        voiceEnrollment = CentralVoiceEnrollment()
        callEngine = nil; callSnapshot = nil; call = CentralCall(); callPreview.update(.cleared)
        settleOrphanedSends(Set(timeline.map(\.id)))
    }
    /// Typed rows the server has not acknowledged, oldest first. The gateway deduplicates a resend by its event ID.
    var outbox: [(id: String, prompt: AssistantPromptEnvelope)] {
        timeline.compactMap { item in
            guard item.via == "text", item.delivery == .sending, item.queued != true, let prompt = outgoing[item.id] else { return nil }
            return (item.id, prompt)
        }
    }
    private func settleOrphanedSends(_ ids: Set<String>) {
        let queued = Set(outbox.map { $0.id })
        for var item in timeline where ids.contains(item.id) && item.delivery == .sending && !queued.contains(item.id) {
            item.delivery = .unconfirmed; conversation.timeline.upsert(item)
        }
        timeline = conversation.timeline.chatItems
        persistConversation()
    }
    var conversationAvatarVersion: Int { conversation.avatarVersion }
    var appearanceLoadedReceipts: [AssistantAppearanceLoadedReceipt] { conversation.avatarLoadedReceipts }
    var appearanceState: AssistantAppearanceState { conversation.appearance }
    func refreshAppearance() async {
        do { guard let session else { throw CentralTextError.unavailable }; try await session.requestAppearanceOptions() }
        catch { self.error = DesktopUserFacingError.message(error) }
    }
    func prepareAppearance(lookID: String, focus: CentralAvatarProfile.Focus, version: Int, quote: AssistantAppearanceQuote) async {
        do { guard let session else { throw CentralTextError.unavailable }; try await session.prepareAppearance(lookID: lookID, focus: focus, expectedVersion: version, quote: quote) }
        catch { self.error = DesktopUserFacingError.message(error) }
    }
    func uploadAppearance(_ jpeg: Data) async throws -> AssistantAppearanceLook {
        guard let pairing, let session else { throw CentralTextError.unavailable }
        let owner = CentralOwnerDataIdentity.pairing(pairing)
        let look = try await AssistantAppearanceImageUpload.upload(jpeg, pairing: pairing)
        guard self.pairing == pairing else { throw CentralTextError.contextChanged() }
        try await session.registerUploadedAppearance(look, owner: owner)
        return look
    }
    func reconcileAppearance() async {
        do { guard let session else { throw CentralTextError.unavailable }; try await session.reconcileAppearance() }
        catch { self.error = DesktopUserFacingError.message(error) }
    }
    func cancelAppearance() async {
        do { guard let session else { throw CentralTextError.unavailable }; try await session.cancelAppearance() }
        catch { self.error = DesktopUserFacingError.message(error) }
    }
    func reuseAppearance(_ version: Int) async {
        do { guard let session else { throw CentralTextError.unavailable }; try await session.reuseAppearance(version: version, expectedVersion: conversation.avatarVersion) }
        catch { self.error = DesktopUserFacingError.message(error) }
    }
    private func acknowledgeLoadedAppearance() {
        guard let version = YimiAvatarStore.shared.loadedVersion, let owner = YimiAvatarStore.shared.pairingIdentity, let session else { return }
        Task { do { try await session.acknowledgeAppearanceLoaded(version: version, owner: owner) } catch { self.error = DesktopUserFacingError.message(error) } }
    }
    private func enqueueTerminal(_ state: CentralTerminalState, connection: UUID) {
        let previous = terminalTransition
        terminalTransition = Task { @MainActor [weak self] in
            await previous?.value
            guard let self, self.connectionID == connection else { return }
            await self.accept(state)
        }
    }
    private func accept(_ state: CentralTerminalState) async {
        guard state.historyGeneration >= terminalHistoryGeneration else { return }
        terminalHistoryGeneration = state.historyGeneration
        let connection = connectionID
        if let reset = state.historyResetID, reset != conversation.historyResetID {
            await composer.clear()?.value
            do {
                try composer.purgeStagedAttachments()
                if let epoch = state.historyEpoch {
                    try await ownerSSH?.acceptTrustedHistoryEpoch(epoch)
                    try await transport?.retireHistoryFiles()
                    try await (desktop as? Desktop)?.acceptTrustedHistoryEpoch(epoch)
                    if hostSideServicesEnabled { try await wechatPreview.acceptTrustedHistoryEpoch(epoch) }
                    syncOwnerSSH()
                }
            } catch { self.error = DesktopUserFacingError.message(error); return }
            guard connectionID == connection else { return }
            timeline = []; conversation.timeline = YimiConversationTimeline()
            outgoing = [:]; unacknowledged = [:]; shownTexts = [:]
            auditEntries = []; errands = []; activities = []; lastTerminalReceiptID = nil
            central.discardProductHistory()
        }
        if state.avatarReceived { YimiAvatarStore.shared.accept(state.avatar, ownerIdentity: state.ownerIdentity, eventID: state.avatarEventID, profileVersion: state.avatarVersion) }
        if terminals != state.terminals { terminals = state.terminals }
        // This model owns its local rows; the coordinator only echoes the cache it was handed at connect, so its copies
        // restore a launch and never overwrite (or bring back) rows changed here since.
        let mine = conversation.timeline.items.filter { $0.seq == nil || $0.delivery != nil }
        let local = mine.isEmpty ? state.timeline.items.filter { $0.seq == nil } : mine
        acknowledgeLoadedAppearance()
        var merged = conversation.timeline
        if mine.isEmpty, !local.isEmpty { merged = YimiConversationTimeline(items: local) }
        let changed = merged.merge(state.timeline, ownerIdentity: state.ownerIdentity, includeLocal: false) || (mine.isEmpty && !local.isEmpty)
        conversation = state
        conversation.timeline = merged
        if changed { timeline = merged.chatItems }
        // Rows restored from a previous run were never sent by this one.
        if mine.isEmpty, !local.isEmpty { settleOrphanedSends(Set(local.map(\.id))) }
        persistConversation()
        if let receipt = state.receipt, receipt.control_id != lastTerminalReceiptID {
            lastTerminalReceiptID = receipt.control_id
            error = receipt.ok ? nil : DesktopUserFacingError.code(receipt.error_code)
        }
        refreshConfirmationPresentation()
    }
    private func refreshConfirmationPresentation() {
        let local = voiceConfirmations.map { item in
            CentralPendingConfirmation(confirmation_id: item.id, kind: item.isNativeApproval ? "native_approval" : "voice",
                text: item.text, expires_in_ms: max(0, Int(item.deadline.timeIntervalSinceNow * 1000)), answer_on: "mac")
        }
        let localIDs = Set(local.map(\.id))
        let remote = conversation.confirmations.filter { !localIDs.contains($0.id) }
        if confirmations != remote { confirmations = remote }
        let pending = remote + local, generation = connectionID
        Task {
            guard connectionID == generation else { return }
            do { try await notifications?.confirmations(pending) }
            catch { self.error = DesktopUserFacingError.message(error) }
        }
    }
    func voiceConfirmationPending(_ id: String) -> Bool {
        confirmingVoice.contains(id) || central.ownerVoice.confirming[id] != nil
    }
    func confirmVoice(_ id: String, choice: CentralVoiceConfirmationChoice? = nil) async {
        guard !voiceConfirmationPending(id), let session else { return }
        let generation = connectionID
        confirmingVoice.insert(id); voiceConfirmationError = nil
        defer { if connectionID == generation { confirmingVoice.remove(id) } }
        do { try await session.confirmVoice(id, choice: choice) }
        catch {
            guard connectionID == generation else { return }
            voiceConfirmationError = DesktopUserFacingError.message(error)
        }
    }
    /// The conversation cache is this model's own durable copy: a launch restores it before anything can save over it
    /// (RQ-131: connecting first saved the empty in-memory state). Only the current pairing's history is restored; an
    /// unreadable cache is reported and then replaced, as the server keeps the history.
    private func restoreConversation() {
        let url = storeURL.appendingPathComponent("conversation.json")
        guard let pairing, FileManager.default.fileExists(atPath: url.path) else { return }
        do {
            var restored = CentralTerminalState()
            try restored.restore(Data(contentsOf: url))
            restored.bindOwner(CentralOwnerDataIdentity.pairing(pairing))
            conversation = restored; timeline = restored.timeline.chatItems
        } catch { self.error = DesktopUserFacingError.message(error) }
    }
    @discardableResult func persistConversation() -> Task<Bool, Never> {
        cacheVersion &+= 1
        let snapshot = conversation, version = cacheVersion, url = storeURL.appendingPathComponent("conversation.json")
        return Task {
            do { try await cacheWriter.write(snapshot, version: version, to: url); return true }
            catch { self.error = DesktopUserFacingError.message(error); return false }
        }
    }
    func controlVoiceEnrollment(_ action: String) async {
        guard let session, connected, !voiceEnrollmentBusy else { return }
        voiceEnrollmentBusy = true
        defer { voiceEnrollmentBusy = false }
        do { try await session.voiceEnrollmentControl(action); error = nil }
        catch { self.error = DesktopUserFacingError.message(error) }
    }

    func accept(_ consumer: AssistantCentralTextConsumer) async {
        let generation = connectionID
        guard consumer.revision >= central.revision else { return }
        let previousError = central.ownerVoice.confirmationError
        central = consumer
        let confirmations = consumer.ownerVoice.confirmations.filter { $0.isNativeApproval || canConfirmVoice }
        if voiceConfirmations != confirmations { voiceConfirmations = confirmations }
        refreshConfirmationPresentation()
        // Follows the shared refusal only when it changes; a local send failure (confirmVoice) outlives unchanged snapshots.
        if consumer.ownerVoice.confirmationError != previousError { voiceConfirmationError = consumer.ownerVoice.confirmationError.map { DesktopUserFacingError.code($0) } }
        if voiceEnrollment != consumer.ownerVoice.enrollment { voiceEnrollment = consumer.ownerVoice.enrollment }
        if call != consumer.call { call = consumer.call }
        if consumer.call.id != nil {
            let before = conversation.timeline.revision
            conversation.timeline.accept(consumer.call, ownerIdentity: consumer.ownerPairingIdentity)
            if conversation.timeline.revision != before {
                timeline = conversation.timeline.chatItems; persistConversation()
            }
        }
        updateDeliveries(consumer)
        if errands != consumer.errands { errands = consumer.errands }
        if activities != consumer.activities.cards { activities = consumer.activities.cards }
        if let presentation = consumer.presentation,
           let key = try? presentation.packet.fields.value("processed_event_id", as: String.self) {
            let id = "her-" + key, text = QwenHandoff.split(presentation.text).display
            if !text.isEmpty {
                let previous = timeline.first { $0.id == id }
                var item = previous ?? YimiItem(id: id, kind: .her, text: text, date: Date())
                item.followLiveReply(text: text, privacy: presentation.privacy)
                if previous != item {
                    conversation.timeline.upsert(item); timeline = conversation.timeline.chatItems
                    persistConversation()
                }
                if presentation.isFinal {
                    unacknowledged[id] = presentation
                    if shownTexts[id] == item.text { await shown(item) }
                }
            }
            if presentation.isFinal, consumer.isLocallySubmitted,
               let processed = try? presentation.packet.fields.value("processed_event_id", as: String.self) {
                do { try await notifications?.reply(id: processed) } catch { self.error = DesktopUserFacingError.message(error) }
            }
        }
        guard connectionID == generation else { return }
        let turn = consumer.voiceTurn
        if listeningText != turn.preview { listeningText = turn.preview }
        guard turn.phase != lastVoicePhase else { return }; lastVoicePhase = turn.phase
        // A failed window before any send has no chat row; a sent turn's outcome is on its row (updateDeliveries).
        if let outcome = turn.unsentOutcome { autoSend = false; voiceFeedback = outcome }
        // Core makes a window ready only with a spoken transcript; an empty one already ended as 没听清.
        if turn.phase == .ready, autoSend, let candidate = turn.candidates.first, let eventID = turn.eventID {
            autoSend = false
            await sendVoice(candidate, eventID: eventID)
        }
    }
    func sendVoice(_ candidate: CentralVoiceCandidate, eventID: String) async {
        let generation = connectionID
        let prompt = AssistantPromptEnvelope(promptID: eventID, text: candidate.transcript)
        let rowID = "me-voice-" + candidate.id
        addOutgoing(prompt, via: "ptt", rowID: rowID)
        do {
            guard let session else { throw CentralTextError.unavailable }
            try await session.sendVoiceTurn(candidate)
            _ = await acceptCurrentSnapshot(from: session, generation: generation)
        } catch {
            guard connectionID == generation else { return }
            if let session, !(await acceptCurrentSnapshot(from: session, generation: generation)) { return }
            failUnsubmitted(prompt)
            if timeline.first(where: { $0.id == rowID })?.delivery == .failed { voiceFeedback = Self.voiceNotSent }
        }
    }
    @discardableResult private func acceptCurrentSnapshot(from source: AssistantSessionCoordinator, generation: UUID) async -> Bool {
        let snapshot = await source.centralTextSnapshot()
        guard connectionID == generation else { return false }
        await accept(snapshot)
        return connectionID == generation
    }
    private func addOutgoing(_ prompt: AssistantPromptEnvelope, via: String = "text", rowID: String? = nil) {
        let id = rowID ?? "me-" + prompt.promptID
        outgoing[id] = prompt
        conversation.timeline.upsert(YimiItem(id: id, kind: .me, text: prompt.text, date: Date(), delivery: .sending, via: via,
            attachments: prompt.attachments.map { CentralTimelineAttachment(name: $0.name, kind: $0.kind, size: Int($0.size)) }, submissionEventID: prompt.promptID))
        timeline = conversation.timeline.chatItems
        let visible = Set(timeline.map(\.id)); outgoing = outgoing.filter { visible.contains($0.key) }
        persistConversation()
    }
    @discardableResult private func setDelivery(_ id: String, _ delivery: YimiItem.Delivery?) -> Bool {
        guard var item = timeline.first(where: { $0.id == id }), item.seq == nil || item.delivery != nil else { return false }
        guard item.delivery != delivery else { return false }
        item.delivery = delivery; item.queued = nil; conversation.timeline.upsert(item)
        timeline = conversation.timeline.chatItems
        return true
    }
    private func failUnsubmitted(_ prompt: AssistantPromptEnvelope) {
        guard let id = outgoing.first(where: { $0.value.promptID == prompt.promptID })?.key else { return }
        // Once Core owns a packet, its delivery state decides the row, even if the caller throws later.
        if central.submissionDelivery(eventID: prompt.promptID) == nil {
            setDelivery(id, .failed); persistConversation()
        }
    }
    /// A row restored from an earlier run keeps only its text; one with files needs its original envelope.
    private func retryPrompt(_ item: YimiItem) -> AssistantPromptEnvelope? {
        outgoing[item.id] ?? (item.kind == .me && item.offersTextResend && (item.attachments ?? []).isEmpty
            ? AssistantPromptEnvelope(promptID: String(item.id.dropFirst("me-".count)), text: item.text) : nil)
    }
    func canRetry(_ item: YimiItem) -> Bool {
        item.offersTextResend && retryPrompt(item) != nil && timeline.first(where: { $0.id == item.id })?.delivery == item.delivery && (item.delivery == .failed || item.delivery == .unconfirmed)
    }
    func retry(_ item: YimiItem) async {
        guard !sending, canRetry(item), let prompt = retryPrompt(item) else { return }
        let generation = connectionID
        sending = true; defer { sending = false }
        do {
            guard let session else { throw CentralTextError.unavailable }
            guard await acceptCurrentSnapshot(from: session, generation: generation) else { return }
            guard canRetry(item) else { return }
            // Within its own session an unconfirmed voice turn resends its identical packet; anything else (a rejected
            // request, or one from an earlier session) is sent again as a new request.
            if item.delivery == .unconfirmed, central.canResendVoice(eventID: prompt.promptID) {
                try await session.retryVoiceSend()
            } else {
                let replacement = AssistantPromptEnvelope(promptID: RealtimeUUIDv7.make(), text: prompt.text, attachments: prompt.attachments)
                conversation.timeline.remove(ids: [item.id])
                outgoing[item.id] = nil
                addOutgoing(replacement, via: item.via ?? "text")
                await submit(replacement, session: session)
            }
            _ = await acceptCurrentSnapshot(from: session, generation: generation)
        } catch { await reportConnectionError(error, generation: generation) }
    }
    func shown(_ item: YimiItem) async {
        let generation = connectionID
        shownTexts[item.id] = item.text
        guard NSApp?.isActive == true, NSApp?.keyWindow?.title == "依米",
              let presentation = unacknowledged[item.id], item.showsFinalReply(QwenHandoff.split(presentation.text).display),
              await persistConversation().value, connectionID == generation,
              conversation.timeline.item(id: item.id)?.text == item.text, let session else { return }
        do {
            let formatter = ISO8601DateFormatter(); formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            try await session.centralTextConsumed(presentation, observedAt: formatter.string(from: Date()))
            unacknowledged[item.id] = nil
        } catch { await reportConnectionError(error, generation: generation) }
    }
    func shownTimeline() async { for item in timeline where shownTexts[item.id] == item.text { await shown(item) } }
    func send() async {
        guard !sending else { return }
        let text = composer.text.trimmingCharacters(in: .whitespacesAndNewlines), attachments = composer.prepare()
        guard !text.isEmpty || !attachments.isEmpty else { return }
        chatWindow.showLatest()
        sending = true; defer { sending = false }
        let prompt = AssistantPromptEnvelope(promptID: RealtimeUUIDv7.make(), text: text.isEmpty ? "请处理这些文件。" : text, attachments: attachments)
        addOutgoing(prompt)
        composer.submitted(text: composer.text, files: Set(composer.files.map(\.id)))
        if !connected, pairing != nil { return }
        guard let session else { failUnsubmitted(prompt); return }
        await submit(prompt, session: session)
    }
    private func submit(_ prompt: AssistantPromptEnvelope, session: AssistantSessionCoordinator) async {
        let generation = connectionID
        do {
            // The row's capture time travels with its event ID, so every send of it is the same event to the gateway.
            let row = timeline.first { $0.submissionEventID == prompt.promptID && $0.kind == .me }
            try await session.submitPrompt(prompt, retained: pairing.flatMap { pairing in row.map {
                AssistantRetainedPrompt(identity: CentralOwnerDataIdentity.pairing(pairing), eventID: prompt.promptID,
                    capturedAt: ISO8601.utc.string(from: $0.date), text: prompt.text, location: nil)
            } })
            guard connectionID == generation else { return }
            error = nil
        } catch {
            // The publish can throw after the server accepted it. Read authority before marking a failure.
            guard await acceptCurrentSnapshot(from: session, generation: generation) else { return }
            failUnsubmitted(prompt)
            return
        }
        _ = await acceptCurrentSnapshot(from: session, generation: generation)
    }
    func setWakeEnabled(_ enabled: Bool) async {
        if !enabled { wakeDefaults?.set(false, forKey: Self.wakeEnabledDefaultsKey) }
        guard let session else { return }
        let generation = connectionID
        do {
            try await session.setWakeEnabled(enabled)
            if enabled { wakeDefaults?.set(true, forKey: Self.wakeEnabledDefaultsKey) }
            _ = await acceptCurrentSnapshot(from: session, generation: generation)
        } catch {
            guard await acceptCurrentSnapshot(from: session, generation: generation) else { return }
            self.error = DesktopUserFacingError.message(error)
        }
    }
    func holdStart() async {
        guard connected, !listening, let session else { return }
        let generation = connectionID
        press &+= 1; let current = press; listening = true; autoSend = false; error = nil; listeningText = ""; voiceFeedback = "已发给依米"
        let canCoordinatorCaptureMic = appActive || call.isActive || callSnapshot?.media.wakeArmed == true || callSnapshot?.media.microphone == .on
        if !canCoordinatorCaptureMic, let realtime = sessionRealtime ?? retainedRealtime {
            backgroundVoicePress = (current, false, realtime)
            var micPublished = false, opened = false
            do {
                _ = try await mediaPermissions.authorize(source: .microphone, userInitiated: true)
                guard connectionID == generation, current > releasedVoicePress, backgroundVoicePress?.id == current else {
                    throw AssistantSessionCoordinatorError.superseded
                }
                if central.voiceTurn.phase == .ready { try? await session.closeVoiceTurn() }
                try await realtime.setMedia(source: .microphone, enabled: true, userInitiated: true, keepPublished: false)
                micPublished = true
                guard connectionID == generation, current > releasedVoicePress, backgroundVoicePress?.id == current else {
                    throw AssistantSessionCoordinatorError.superseded
                }
                opened = true
                try await session.openVoiceTurn(operationID: "voice-" + UUID().uuidString.lowercased())
                guard connectionID == generation, current > releasedVoicePress, backgroundVoicePress?.id == current else {
                    throw AssistantSessionCoordinatorError.superseded
                }
                backgroundVoicePress = (current, true, realtime)
            } catch {
                if backgroundVoicePress?.id == current { backgroundVoicePress = nil }
                if opened { try? await session.closeVoiceTurn() }
                if micPublished {
                    try? await realtime.setMedia(source: .microphone, enabled: false, userInitiated: true, keepPublished: call.isActive)
                }
                if connectionID == generation, current > releasedVoicePress {
                    let message = DesktopUserFacingError.message(error)
                    self.error = message; voiceFeedback = message; listening = false
                }
            }
            return
        }
        do { try await session.pressVoiceTurn(current) } catch {
            if connectionID == generation, current > releasedVoicePress {
                let message = DesktopUserFacingError.message(error)
                self.error = message; voiceFeedback = message; listening = false
            }
        }
    }
    func holdEnd() async {
        guard listening, let session else { return }
        let generation = connectionID, current = press
        releasedVoicePress = max(releasedVoicePress, current)
        listening = false; autoSend = true; voiceFeedback = "正在识别…"; error = nil
        if let bg = backgroundVoicePress, bg.id == current {
            backgroundVoicePress = nil
            guard bg.open else {
                autoSend = false; voiceFeedback = "没听清，请按住再说一次"
                return
            }
            do {
                try await session.commitVoiceTurn()
            } catch {
                if connectionID == generation {
                    self.error = DesktopUserFacingError.message(error); autoSend = false; voiceFeedback = "未能发送，请再试一次"
                }
            }
            try? await bg.realtime.setMedia(source: .microphone, enabled: false, userInitiated: true, keepPublished: call.isActive)
            return
        }
        do {
            let committed = try await session.releaseVoiceTurn(current, cancel: false)
            guard connectionID == generation else { return }
            if !committed { autoSend = false; voiceFeedback = "没听清，请按住再说一次" }
        } catch {
            guard connectionID == generation else { return }
            self.error = DesktopUserFacingError.message(error); autoSend = false; voiceFeedback = "未能发送，请再试一次"
        }
    }
    func holdCancel() async {
        let generation = connectionID, current = press
        releasedVoicePress = max(releasedVoicePress, current)
        listening = false; autoSend = false; voiceFeedback = "已取消"
        if let bg = backgroundVoicePress, bg.id == current {
            backgroundVoicePress = nil
            if bg.open {
                do { try await session?.closeVoiceTurn() }
                catch { if connectionID == generation { self.error = DesktopUserFacingError.message(error) } }
                try? await bg.realtime.setMedia(source: .microphone, enabled: false, userInitiated: true, keepPublished: call.isActive)
            }
            return
        }
        do { _ = try await session?.releaseVoiceTurn(current, cancel: true) }
        catch { if connectionID == generation { self.error = DesktopUserFacingError.message(error) } }
    }
    private func syncOwnerSSH() {
        ownerSSH?.update(pairing: pairing, paused: pause.paused) { [weak self] message in
            guard let self else { return }
            if let message { error = message } else if error == ownerSSHError { error = nil }
            ownerSSHError = message
        }
    }
    func togglePause() async { if (await desktop.pauseState()).paused { await desktop.resume(.manual) } else { ownerSSH?.shutdown(); await desktop.pause(.manual) } }
    var chatEntries: [DesktopChatEntry] {
        let shown = chatWindow.rows(timeline)
        let floor = shown.count < timeline.count ? shown.first?.date : nil
        let messages = YimiChatRow.build(shown).map { row -> DesktopChatEntry in
            switch row { case .message(let item): .message(item); case .call(let section): .call(section) }
        }
        let files = auditEntries.filter { $0.result == "ok" && $0.undoneAt == nil && $0.reveal != nil && ["save_from_workshop", "write_file"].contains($0.tool) && $0.at >= (floor ?? .distantPast) }.map(DesktopChatEntry.file)
        // Server sequence owns message order, including equal/earlier timestamps on late call answers.
        var entries = messages
        for file in files.sorted(by: { $0.date == $1.date ? $0.id < $1.id : $0.date < $1.date }) {
            let index = entries.firstIndex { $0.date > file.date } ?? entries.endIndex
            entries.insert(file, at: index)
        }
        let layout = YimiActivityLayout(items: timeline, activities: activities, consumer: central)
        let unanchored = Dictionary(uniqueKeysWithValues: layout.under.flatMap { id, cards in
            cards.filter { layout.anchor(for: $0) == nil }.map { ($0.id, id) }
        })
        var leading = 0
        for activity in activities {
            let collapsed = activity.collapsed(replyProcessedIDs: layout.replyProcessedIDs)
            let entry = DesktopChatEntry.activity(activity, collapsed: collapsed)
            if let anchor = layout.anchor(for: activity) ?? unanchored[activity.id] {
                // An activity anchored above the window is older history and stays hidden with it.
                if let index = entries.firstIndex(where: { $0.contains(itemID: anchor) }) {
                    var after = index + 1
                    while after < entries.count, case .activity = entries[after] { after += 1 }
                    entries.insert(entry, at: after)
                }
            } else if floor == nil { entries.insert(entry, at: leading); leading += 1 }
        }
        return entries
    }
    func authorizeOnboardingFolders(suggestions: Set<String>, output: Bool,
                                    home: URL = FileManager.default.homeDirectoryForCurrentUser) async throws {
        for name in suggestions.sorted() { _ = try await desktop.authorize(folder: home.appendingPathComponent(name), write: true) }
        if output {
            let folder = home.appendingPathComponent("Documents/依米", isDirectory: true)
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            _ = try await desktop.authorize(folder: folder, write: true)
        }
        await refreshFolders()
    }
    func refreshFolders() async { folders = await desktop.folders() }
    func refreshActivity() async {
        do { auditEntries = try await desktop.audit(before: nil, limit: 100); grants = await desktop.grants() }
        catch { self.error = DesktopUserFacingError.message(error) }
    }
    func loadOlderActivity() async {
        guard let before = auditEntries.last?.at else { return }
        do { auditEntries += try await desktop.audit(before: before, limit: 100) } catch { self.error = DesktopUserFacingError.message(error) }
    }
    func loadOlder() async {
        guard chatWindow.older(loaded: timeline.count) else { return }
        guard let seq = timeline.compactMap(\.seq).min() else { return }
        do { try await session?.loadOlderTimeline(beforeSeq: seq) } catch { self.error = DesktopUserFacingError.message(error) }
    }
    func cancelErrand(_ id: String) async { do { try await session?.cancelErrand(id) } catch { self.error = DesktopUserFacingError.message(error) } }
    func terminalRevoke(_ id: String) async { do { try await session?.revokeTerminal(deviceID: id) } catch { self.error = DesktopUserFacingError.message(error) } }
    func terminalPause(_ id: String, paused: Bool) async { do { try await session?.pauseDesktop(deviceID: id, paused: paused) } catch { self.error = DesktopUserFacingError.message(error) } }
    func unpair() async {
        guard canUnpair, let pairing else { return }
        unpairing = true
        defer { unpairing = false }
        ownerSSH?.shutdown()
        if let ownerSSH {
            do { try ownerSSH.rememberRevocation(pairing) }
            catch {
                await clearPairing()
                self.error = "这台电脑已停止连接；云端解绑意图未能保存：" + DesktopUserFacingError.message(error)
                return
            }
            await clearPairing()
            resumeRevocations()
        } else {
            let coordinator = session
            await clearPairing()
            do { try await coordinator?.revokeTerminal(deviceID: pairing.deviceID) }
            catch { self.error = DesktopUserFacingError.message(error) }
        }
    }
    private func resumeRevocations() {
        do {
            if try ownerSSH?.hasPendingRevocations() == true { unpairStatus = "已在本机解除；服务器端待同步" }
        } catch { self.error = DesktopUserFacingError.message(error) }
        ownerSSH?.resumeRevocations { [weak self] message in
            guard let self else { return }
            if let message { error = message }
            else {
                if error == revocationError { error = nil }
                if unpairStatus != nil { unpairStatus = "这台电脑已解除配对" }
            }
            revocationError = message
        }
    }
    private func transitionDesktop(active: Bool) -> Task<Void, Never> {
        if !active { desktopReady = false }
        let previous = desktopTransition, generation = connectionID, wire = transport
        let next = Task { [desktop] in
            await previous?.value
            if active {
                guard connectionID == generation, let wire else { return }
                await desktop.start(transport: wire)
            } else {
                await desktop.stop()
                do { try await wire?.removeTemporaryFiles() } catch { self.error = DesktopUserFacingError.message(error) }
            }
        }
        desktopTransition = next
        return next
    }
    func shutdownSilentTestSession() async {
        terminating = true
        observerConnectionID = nil
        connectionID = UUID()
        pendingConnect?.cancel(); pendingConnect = nil
        reconnect?.cancel(); reconnect = nil
        connectionNotice?.cancel(); connectionNotice = nil
        networkObservation?.cancel(); networkObservation = nil
        observation?.cancel(); observation = nil
        paymentObservation?.cancel(); paymentObservation = nil
        await screenSharing?.stop()
        transport?.finish()
        await stopCoordinators(active: session, retained: retainedCoordinator, reason: "silent_test_quit", disableWake: true)
        await transitionDesktop(active: false).value
        session = nil; transport = nil; screenSharing = nil; callEngine = nil
        connected = false
    }
    func prepareForTermination() async throws {
        terminating = true
        observerConnectionID = nil
        connectionID = UUID()
        pendingConnect?.cancel(); pendingConnect = nil
        reconnect?.cancel(); reconnect = nil
        connectionNotice?.cancel(); connectionNotice = nil
        networkObservation?.cancel(); networkObservation = nil
        observation?.cancel(); observation = nil
        wechatPreview.stop()
        if pairing != nil { _ = await persistConversation().value }
        await composer.clear()?.value
        ownerSSH?.shutdown()
        let wire = transport
        wire?.finish()
        let stopped = transitionDesktop(active: false)
        transport = nil
        await screenSharing?.stop()
        screenSharing = nil
        await stopCoordinators(active: session, retained: retainedCoordinator, reason: "user_stop", disableWake: true)
        session = nil
        connected = false
        await stopped.value
        try await wire?.removeTemporaryFiles()
        if await androidHost?.requiresShutdown() == true {
            try await androidHost?.shutdown()
        }
    }
    private func clearPairing() async {
        connectionNotice?.cancel(); connectionNotice = nil; connectionFailure = nil; retryAfterAttempt = false
        resent = []; sending = false; backgroundVoicePress = nil
        externalCheckouts = []; payment.receive(.detached)
        wechatPreview.stop(); ownerSSH?.shutdown()
        observerConnectionID = nil
        terminalCacheLoaded = false
        wakeDefaults?.removeObject(forKey: Self.wakeEnabledDefaultsKey)
        let clearing = UUID(); connectionID = clearing
        pendingConnect?.cancel(); pendingConnect = nil
        reconnect?.cancel(); reconnect = nil; reconnectAttempt = 0
        let old = session, singleton = retainedCoordinator, oldWire = transport, oldScreen = screenSharing
        session = nil; transport = nil; screenSharing = nil; oldWire?.finish()
        YimiAvatarStore.shared.bind(nil)
        let clearDraft = composer.clear()
        await clearDraft?.value
        do { try composer.purgeStagedAttachments() } catch { self.error = DesktopUserFacingError.message(error) }
        conversation = CentralTerminalState(); unacknowledged = [:]; shownTexts = [:]; outgoing = [:]; central = AssistantCentralTextConsumer(); lastTerminalReceiptID = nil
        listening = false; listeningText = ""; autoSend = false; lastVoicePhase = nil
        callEngine = nil; callSnapshot = nil; call = CentralCall(); callPreview.update(.cleared)
        voiceEnrollment = CentralVoiceEnrollment()
        connected = false; pairing = nil; connectionLabel = "这台电脑已解除配对"
        timeline = []; terminals = []; confirmations = []; errands = []; activities = []
        voiceConfirmations = []; confirmingVoice = []; voiceConfirmationError = nil
        do { try pairingController?.clearPairing() } catch { self.error = DesktopUserFacingError.message(error) }
        do {
            let cache = storeURL.appendingPathComponent("conversation.json")
            cacheVersion &+= 1
            try await cacheWriter.remove(version: cacheVersion, at: cache)
        } catch { self.error = DesktopUserFacingError.message(error) }
        let stopped = transitionDesktop(active: false)
        let teardown = Task { [weak self] in
            await oldScreen?.stop()
            await self?.stopCoordinators(active: old, retained: singleton, reason: "desktop_unpaired", disableWake: true)
            await stopped.value
            do { try await oldWire?.removeTemporaryFiles() } catch { self?.error = DesktopUserFacingError.message(error) }
            guard let self, connectionID == clearing else { return }
            do { try await wechatPreview.reset() } catch { self.error = error.localizedDescription }
            guard connectionID == clearing else { return }
            do { try await notifications?.confirmations([]) } catch { self.error = DesktopUserFacingError.message(error) }
            guard connectionID == clearing else { return }
            do { try await androidHost?.shutdown() } catch { self.error = error.localizedDescription }
        }
        desktopTransition = teardown
        await teardown.value
    }

}

private struct DesktopIdentity: DeviceIdentityStoring {
    let store: DesktopPairingStore
    func deviceID() throws -> UUID {
        guard let data = try store.loadPairingData(), let id = UUID(uuidString: try RealtimeDevicePairing.decode(data).deviceID) else { throw RealtimeDevicePairingError.invalidPairing }
        return id
    }
}

/// Local file outcomes share the conversation's chronology; the audit remains their authority.
enum DesktopChatEntry: Identifiable {
    case message(YimiItem), call(YimiCallSection), file(AuditEntry), activity(ActivityPresentation, collapsed: Bool)
    var id: String { switch self { case .message(let item): "message-" + item.id; case .call(let section): section.id; case .file(let entry): "file-" + entry.id; case .activity(let activity, _): "activity-" + activity.id } }
    var date: Date { switch self { case .message(let item): item.date; case .call(let section): section.date; case .file(let entry): entry.at; case .activity(let activity, _): activity.arrivedAt } }
    func contains(itemID: String) -> Bool {
        switch self {
        case .message(let item): item.id == itemID
        case .call(let section): section.members.contains { $0.id == itemID }
        default: false
        }
    }
}

@MainActor final class DesktopSkyFloor: SkyCallFloorHostPort {
    weak var engine: DesktopCallEngine?
    private var restore = false

    func setSkyMuted(_ muted: Bool, callID: String) async throws {
        guard let engine else { throw CentralTextError.unavailable }
        let call = await engine.coordinator.centralTextSnapshot().call
        guard call.id == callID, call.isActive else {
            if muted { throw CentralTextError.unavailable }
            return
        }
        if muted {
            restore = await engine.coordinator.presentationSnapshot().media.callMicrophone == .on
            try await engine.setMuted(true)
            guard await engine.coordinator.presentationSnapshot().media.callMicrophone == .off else {
                throw CentralTextError.unavailable
            }
        } else if restore {
            restore = false
            try await engine.setMuted(false)
        }
    }
}
