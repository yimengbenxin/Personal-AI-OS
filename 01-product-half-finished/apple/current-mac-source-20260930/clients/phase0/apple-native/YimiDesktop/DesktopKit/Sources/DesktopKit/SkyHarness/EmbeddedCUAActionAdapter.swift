import AppKit
import Darwin

actor EmbeddedCUAActionAdapter: SkyActionExecutorPort {
    private struct WindowKey: Hashable { let pid: pid_t, id: Int, width: Int, height: Int }

    private let host: EmbeddedCUA
    private let window: @Sendable (String, Int?) -> (pid_t, Int, CGRect, CGRect, CGFloat)?
    private let launcher: @Sendable (String) async throws -> Void
    private var channel: FileHandle?
    private var buffer = Data()
    private var windowFrames: [WindowKey: CGSize] = [:]

    init(host: EmbeddedCUA, window: @escaping @Sendable (String, Int?) -> (pid_t, Int, CGRect, CGRect, CGFloat)? = { bundle, preferredWindowID in
        let display = CGMainDisplayID(), bounds = CGDisplayBounds(display)
        guard let mode = CGDisplayCopyDisplayMode(display),
              let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
                as? [[String: Any]] else { return nil }
        let windows = rows.compactMap { row -> (pid_t, Int, CGRect)? in
            guard row[kCGWindowLayer as String] as? Int == 0,
                  let id = row[kCGWindowNumber as String] as? Int,
                  preferredWindowID == nil || id == preferredWindowID,
                  let pid = row[kCGWindowOwnerPID as String] as? pid_t,
                  NSRunningApplication(processIdentifier: pid)?.bundleIdentifier == bundle,
                  let dict = row[kCGWindowBounds as String] as? NSDictionary,
                  let rect = CGRect(dictionaryRepresentation: dict), rect.intersects(bounds) else { return nil }
            return (pid, id, rect)
        }
        guard let (pid, id, rect) = SkyCapturedTarget.largestWindow(in: windows, frame: { $0.2 }) else { return nil }
        return (pid, id, rect, bounds, CGFloat(mode.pixelWidth) / bounds.width)
    }, launcher: @escaping @Sendable (String) async throws -> Void = { bundle in
        guard let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundle) else { throw SkyFailure.action }
        let config = NSWorkspace.OpenConfiguration()
        config.activates = false
        do { _ = try await NSWorkspace.shared.openApplication(at: url, configuration: config) }
        catch { throw SkyFailure.action }
    }) {
        self.host = host
        self.launcher = launcher
        self.window = window
    }

    func execute(_ action: SkyDesktopAction, capturedTarget: SkyCapturedTarget? = nil) async throws {
        if action.tool == .wait { try await Task.sleep(for: .milliseconds(500)); return }
        let bundle = action.target.bundle_id
        if action.tool == .open_app {
            if window(bundle, nil) != nil { return }
            try await launcher(bundle)
            let deadline = ContinuousClock.now + .milliseconds(2500)
            while window(bundle, nil) == nil {
                try Task.checkCancellation()
                guard ContinuousClock.now < deadline else { throw SkyFailure.action }
                try await Task.sleep(until: min(deadline, .now + .milliseconds(50)), clock: .continuous)
            }
            return
        }
        let matchedID = capturedTarget?.bundleID == bundle ? capturedTarget?.windowID : nil
        guard let (pid, id, rect, screen, scale) = window(bundle, matchedID) else { throw SkyFailure.action }
        func resolve(_ x: Double?, _ y: Double?) throws -> CGPoint {
            guard let x, let y else { throw SkyFailure.action }
            let span = SkyActionTarget.coordinateSpan
            guard (0...span).contains(x), (0...span).contains(y) else { throw SkyFailure.action }
            if matchedID != nil {
                return CGPoint(x: x / span, y: y / span)
            }
            let p = CGPoint(x: screen.minX + screen.width * x / span, y: screen.minY + screen.height * y / span)
            guard rect.contains(p), screen.contains(p) else { throw SkyFailure.action }
            return CGPoint(x: (p.x - rect.minX) / rect.width, y: (p.y - rect.minY) / rect.height)
        }
        var name = action.tool.rawValue
        var args: [String: Any] = ["pid": pid, "window_id": id]
        var points: [(String, CGPoint)] = []
        if action.tool != .inspect { args["delivery_mode"] = "background" }
        switch action.tool {
        case .click, .double_click, .right_click:
            points = [("", try resolve(action.target.x, action.target.y))]
        case .scroll:
            points = [("", try resolve(action.target.x, action.target.y))]
            guard let direction = action.direction else { throw SkyFailure.action }
            args["direction"] = direction
            args["amount"] = action.amount
        case .drag:
            points = [("from_", try resolve(action.target.x, action.target.y)),
                      ("to_", try resolve(action.to_x, action.to_y))]
        case .type:
            guard let text = action.text else { throw SkyFailure.action }
            name = "type_text"
            args["text"] = text
        case .key:
            guard let key = action.key else { throw SkyFailure.action }
            let keys = key.components(separatedBy: "+")
            name = keys.count > 1 ? "hotkey" : "press_key"
            if keys.count > 1 { args["keys"] = keys } else { args["key"] = key }
        case .inspect: break
        case .open_app, .wait: return
        }
        if channel == nil {
            do {
                let path = try host.acquire(owner: "sky")
                try Task.checkCancellation()
                var address = sockaddr_un()
                address.sun_family = sa_family_t(AF_UNIX)
                address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
                guard path.utf8.count < MemoryLayout.size(ofValue: address.sun_path) else { throw SkyFailure.cua }
                withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: Array(path.utf8) + [0]) }
                let fd = socket(AF_UNIX, SOCK_STREAM, 0)
                guard fd >= 0 else { throw SkyFailure.cua }
                channel = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
                var yes: Int32 = 1, timeout = timeval(tv_sec: 5, tv_usec: 0)
                setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &yes, socklen_t(MemoryLayout.size(ofValue: yes)))
                for option in [SO_RCVTIMEO, SO_SNDTIMEO] {
                    setsockopt(fd, SOL_SOCKET, option, &timeout, socklen_t(MemoryLayout.size(ofValue: timeout)))
                }
                let result = withUnsafePointer(to: &address) {
                    $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
                }
                guard result == 0 else { throw SkyFailure.cua }
            } catch {
                channel = nil
                buffer.removeAll()
                windowFrames.removeAll()
                try? host.release(owner: "sky")
                throw SkyFailure.cua
            }
        }
        try Task.checkCancellation()
        do {
            if action.tool == .inspect {
                _ = try ensureWindowFrame(pid: pid, id: id, rect: rect, scale: scale, force: true)
                return
            }
            if !points.isEmpty {
                let frame = try ensureWindowFrame(pid: pid, id: id, rect: rect, scale: scale)
                for (prefix, p) in points {
                    args[prefix + "x"] = (p.x * frame.width).rounded()
                    args[prefix + "y"] = (p.y * frame.height).rounded()
                }
            }
            let reply = try call(name, args)
            if [.click, .double_click, .right_click].contains(action.tool),
               let sc = reply["structuredContent"] as? [String: Any],
               sc["route"] as? String == "accessibility",
               sc["effect"] as? String == "unverifiable" {
                args["delivery_mode"] = "foreground"
                _ = try call(name, args)
            }
        } catch SkyFailure.action { throw SkyFailure.action }
        catch { stop(); throw SkyFailure.cua }
    }

    private func ensureWindowFrame(pid: pid_t, id: Int, rect: CGRect, scale: CGFloat, force: Bool = false) throws -> CGSize {
        let key = WindowKey(pid: pid, id: id, width: Int(rect.width.rounded()), height: Int(rect.height.rounded()))
        if !force, let cached = windowFrames[key] { return cached }
        let result = try call("get_window_state", ["pid": pid, "window_id": id, "include_accessibility_tree": false])
        let sc = result["structuredContent"] as? [String: Any]
        let width = (sc?["screenshot_width"] as? NSNumber)?.doubleValue ?? 0
        let height = (sc?["screenshot_height"] as? NSNumber)?.doubleValue ?? 0
        let size = width > 0 && height > 0 ? CGSize(width: width, height: height)
            : CGSize(width: rect.width * scale, height: rect.height * scale)
        windowFrames[key] = size
        return size
    }

    private func call(_ name: String, _ args: [String: Any]) throws -> [String: Any] {
        guard let channel else { throw SkyFailure.cua }
        let request: [String: Any] = ["method": "call", "name": name, "args": args]
        try channel.write(contentsOf: JSONSerialization.data(withJSONObject: request) + [10])
        while !buffer.contains(10) {
            var bytes = [UInt8](repeating: 0, count: 16384)
            let count = recv(channel.fileDescriptor, &bytes, bytes.count, 0)
            guard count > 0 else { throw SkyFailure.cua }
            buffer.append(contentsOf: bytes.prefix(count))
        }
        let end = buffer.firstIndex(of: 10)!
        let line = buffer[..<end]
        buffer.removeSubrange(...end)
        guard let reply = try JSONSerialization.jsonObject(with: line) as? [String: Any] else { throw SkyFailure.cua }
        let result = reply["result"] as? [String: Any]
        guard reply["ok"] as? Bool == true, result?["isError"] as? Bool != true else { throw SkyFailure.action }
        return result ?? [:]
    }

    func stop() {
        windowFrames.removeAll()
        guard channel != nil else { return }
        channel = nil
        buffer.removeAll()
        try? host.release(owner: "sky")
    }
}
