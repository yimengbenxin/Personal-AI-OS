import Foundation
import Darwin

enum OwnerExecScope {
    struct Refusal: Error { let code: String }
    static func fail(_ code: String) -> Never { fputs(code + "\n", stderr); exit(1) }

    static func birth(_ pid: pid_t) -> String? {
        var info = proc_bsdinfo()
        guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, Int32(MemoryLayout<proc_bsdinfo>.size)) == MemoryLayout<proc_bsdinfo>.size,
              info.pbi_status != UInt32(SZOMB) else { return nil }
        return "\(info.pbi_start_tvsec).\(info.pbi_start_tvusec)"
    }

    static func members(_ session: pid_t) throws -> [(pid_t, String)] {
        let ps = Process(), pipe = Pipe()
        ps.executableURL = URL(fileURLWithPath: "/bin/ps")
        ps.arguments = ["-axo", "pid=,stat="]; ps.standardOutput = pipe
        try ps.run(); let data = pipe.fileHandleForReading.readDataToEndOfFile(); ps.waitUntilExit()
        guard ps.terminationStatus == 0 else { throw Refusal(code: "EXEC_SCOPE_CLEANUP_UNCONFIRMED") }
        return String(decoding: data, as: UTF8.self).split(separator: "\n").compactMap { line in
            let fields = line.split(whereSeparator: \.isWhitespace)
            guard fields.count == 2, let pid = pid_t(fields[0]), pid != ps.processIdentifier, getsid(pid) == session,
                  !fields[1].hasPrefix("Z") else { return nil }
            return (pid, String(fields[1]))
        }
    }

    static func spawn(_ arguments: [String], output: Int32? = nil) throws -> pid_t {
        var args = arguments.map { strdup($0) } + [nil]
        defer { for arg in args { free(arg) } }
        var actions: posix_spawn_file_actions_t?
        posix_spawn_file_actions_init(&actions)
        defer { posix_spawn_file_actions_destroy(&actions) }
        if let output {
            posix_spawn_file_actions_adddup2(&actions, output, STDOUT_FILENO)
            posix_spawn_file_actions_adddup2(&actions, output, STDERR_FILENO)
            posix_spawn_file_actions_addclose(&actions, output)
        }
        var pid: pid_t = 0
        guard args.withUnsafeMutableBufferPointer({ posix_spawn(&pid, $0[0]!, &actions, nil, $0.baseAddress!, environ) }) == 0 else {
            throw Refusal(code: "EXEC_SCOPE_UNAVAILABLE")
        }
        return pid
    }

    static func wait(_ pid: pid_t) throws -> Int32 {
        var status: Int32 = 0, waited: pid_t
        repeat { waited = waitpid(pid, &status, 0) } while waited < 0 && errno == EINTR
        guard waited == pid else { throw Refusal(code: "EXEC_SCOPE_CLEANUP_UNCONFIRMED") }
        return status & 0x7f == 0 ? (status >> 8) & 0xff : 128 + (status & 0x7f)
    }

    static func stop(_ session: pid_t, except: pid_t?) throws {
        let deadline = Date().addingTimeInterval(5)
        while true {
            let remaining = try members(session).filter { $0.0 != except }
            if remaining.isEmpty { return }
            let running = remaining.filter { !$0.1.hasPrefix("T") }
            for (pid, _) in running where kill(pid, SIGSTOP) != 0 && errno != ESRCH {
                throw Refusal(code: "EXEC_SCOPE_CLEANUP_UNCONFIRMED")
            }
            if running.isEmpty {
                for (pid, _) in remaining where kill(pid, SIGKILL) != 0 && errno != ESRCH {
                    throw Refusal(code: "EXEC_SCOPE_CLEANUP_UNCONFIRMED")
                }
            }
            guard Date() < deadline else { throw Refusal(code: "EXEC_SCOPE_CLEANUP_UNCONFIRMED") }
            usleep(20_000)
        }
    }

    static func locked<T>(_ directory: URL, _ work: () throws -> T) throws -> T {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let fd = open(directory.appendingPathComponent("lock").path, O_CREAT | O_RDWR | O_CLOEXEC, 0o600)
        guard fd >= 0 else { throw Refusal(code: "EXEC_SCOPE_CLEANUP_UNCONFIRMED") }
        defer { close(fd) }
        guard flock(fd, LOCK_EX) == 0 else { throw Refusal(code: "EXEC_SCOPE_CLEANUP_UNCONFIRMED") }
        defer { flock(fd, LOCK_UN) }
        return try work()
    }

    static func save(_ text: String, to url: URL) throws {
        let fd = open(url.path, O_CREAT | O_WRONLY | O_TRUNC, 0o600)
        guard fd >= 0 else { throw Refusal(code: "EXEC_SCOPE_CLEANUP_UNCONFIRMED") }
        defer { close(fd) }
        let data = Data(text.utf8)
        guard data.withUnsafeBytes({ write(fd, $0.baseAddress, $0.count) }) == data.count, fsync(fd) == 0 else {
            throw Refusal(code: "EXEC_SCOPE_CLEANUP_UNCONFIRMED")
        }
        var parent = url.deletingLastPathComponent()
        for _ in 0..<4 {
            let directory = open(parent.path, O_RDONLY)
            guard directory >= 0 else { throw Refusal(code: "EXEC_SCOPE_CLEANUP_UNCONFIRMED") }
            let result = fsync(directory); close(directory)
            guard result == 0 else { throw Refusal(code: "EXEC_SCOPE_CLEANUP_UNCONFIRMED") }
            parent.deleteLastPathComponent()
        }
    }

    static func cleanup(_ scope: URL) throws {
        try save("", to: scope.appendingPathComponent("revoked"))
        let children = scope.appendingPathComponent("children", isDirectory: true)
        for entry in try FileManager.default.contentsOfDirectory(at: children, includingPropertiesForKeys: nil) {
            guard let pid = pid_t(entry.lastPathComponent) else { throw Refusal(code: "EXEC_SCOPE_CLEANUP_UNCONFIRMED") }
            let expected = try String(contentsOf: entry, encoding: .utf8)
            if birth(pid) == expected {
                guard kill(pid, SIGSTOP) == 0, birth(pid) == expected else { throw Refusal(code: "EXEC_SCOPE_CLEANUP_UNCONFIRMED") }
                try stop(pid, except: nil)
            } else if !(try members(pid)).isEmpty {
                throw Refusal(code: "EXEC_SCOPE_CLEANUP_UNCONFIRMED")
            }
        }
        let root = scope.appendingPathComponent("root")
        var rootIdentity: (pid_t, String)?
        if FileManager.default.fileExists(atPath: root.path) {
            let fields = try String(contentsOf: root, encoding: .utf8).split(separator: " ")
            guard fields.count == 2, let pid = pid_t(fields[0]) else { throw Refusal(code: "EXEC_SCOPE_CLEANUP_UNCONFIRMED") }
            if pid != getpid(), birth(pid) == String(fields[1]) {
                if kill(pid, SIGTERM) != 0 && errno != ESRCH { throw Refusal(code: "EXEC_SCOPE_CLEANUP_UNCONFIRMED") }
                rootIdentity = (pid, String(fields[1]))
            }
        }
        let deadline = Date().addingTimeInterval(5)
        while let rootIdentity, birth(rootIdentity.0) == rootIdentity.1 {
            guard Date() < deadline else { throw Refusal(code: "EXEC_SCOPE_CLEANUP_UNCONFIRMED") }
            usleep(20_000)
        }
    }

    static func dispatch(_ command: String, directory: URL, identity: String) throws {
        var fields: [String] = [], word = "", quote: Character?, escape = false, started = false
        for c in command {
            if escape { word.append(c); escape = false; started = true; continue }
            if quote == "'" { if c == "'" { quote = nil } else { word.append(c) }; continue }
            if c == "\\" { escape = true; started = true; continue }
            if let q = quote { if c == q { quote = nil } else { word.append(c) }; continue }
            if c == "'" || c == "\"" { quote = c; started = true }
            else if c.isWhitespace { if started { fields.append(word); word = ""; started = false } }
            else { word.append(c); started = true }
        }
        guard quote == nil, !escape else { throw Refusal(code: "EXEC_SCOPE_PROTOCOL_INVALID") }
        if started { fields.append(word) }
        guard (fields.count == 4 || fields.count == 5), fields[0] == "workshop-scope",
              fields[2].range(of: "^[0-9a-f]{32}$", options: .regularExpression) != nil,
              fields[3].range(of: "^[0-9a-f]{32}$", options: .regularExpression) != nil,
              (fields[1] == "exec" ? fields.count == 5 : fields.count == 4 && ["start", "revoke"].contains(fields[1])) else {
            throw Refusal(code: "EXEC_SCOPE_PROTOCOL_INVALID")
        }
        guard fields[3] == identity else { throw Refusal(code: "EXEC_SCOPE_IDENTITY_MISMATCH") }
        let scope = directory.appendingPathComponent(identity).appendingPathComponent(fields[2], isDirectory: true)
        let root = scope.appendingPathComponent("root"), revoked = scope.appendingPathComponent("revoked")
        if fields[1] == "exec", fields[4] == "/usr/bin/true" {
            var watcher: (Int32, Int32)?
            try locked(directory) {
                try FileManager.default.createDirectory(at: scope.appendingPathComponent("children"), withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
                if !FileManager.default.fileExists(atPath: root.path), !FileManager.default.fileExists(atPath: revoked.path) {
                    let fd = open(scope.path, O_EVTONLY | O_CLOEXEC), queue = kqueue()
                    guard fd >= 0, queue >= 0 else {
                        if fd >= 0 { close(fd) }; if queue >= 0 { close(queue) }
                        throw Refusal(code: "EXEC_SCOPE_UNAVAILABLE")
                    }
                    var event = kevent(ident: UInt(fd), filter: Int16(EVFILT_VNODE),
                                       flags: UInt16(EV_ADD | EV_CLEAR), fflags: UInt32(NOTE_WRITE), data: 0, udata: nil)
                    guard kevent(queue, &event, 1, nil, 0, nil) == 0 else {
                        close(fd); close(queue); throw Refusal(code: "EXEC_SCOPE_UNAVAILABLE")
                    }
                    watcher = (fd, queue)
                }
            }
            if let (fd, queue) = watcher {
                defer { close(fd); close(queue) }
                var event = kevent(), timeout = timespec(tv_sec: 25, tv_nsec: 0)
                guard kevent(queue, nil, 0, &event, 1, &timeout) >= 0 else { throw Refusal(code: "EXEC_SCOPE_UNAVAILABLE") }
            }
        }
        var process: pid_t?
        try locked(directory) {
            try FileManager.default.createDirectory(at: scope.appendingPathComponent("children"), withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            if fields[1] == "revoke" { try cleanup(scope); return }
            guard !FileManager.default.fileExists(atPath: revoked.path) else { throw Refusal(code: fields[1] == "start" ? "EXEC_SCOPE_REVOKED" : "EXEC_SCOPE_UNAVAILABLE") }
            if fields[1] == "start" {
                guard !FileManager.default.fileExists(atPath: root.path), let born = birth(getpid()) else { throw Refusal(code: "EXEC_SCOPE_UNAVAILABLE") }
                try save("\(getpid()) \(born)", to: root); return
            }
            guard FileManager.default.fileExists(atPath: root.path) else { throw Refusal(code: "EXEC_SCOPE_UNAVAILABLE") }
            let entry = try String(contentsOf: root, encoding: .utf8).split(separator: " ")
            guard entry.count == 2, let pid = pid_t(entry[0]), birth(pid) == String(entry[1]) else { throw Refusal(code: "EXEC_SCOPE_UNAVAILABLE") }
            let child = try spawn([CommandLine.arguments[0], "--scope-child", directory.path, scope.path, fields[4]])
            do {
                while birth(child) != nil && getsid(child) != child { usleep(1_000) }
                guard getsid(child) == child, let born = birth(child) else { throw Refusal(code: "EXEC_SCOPE_UNAVAILABLE") }
                try save(born, to: scope.appendingPathComponent("children/\(child)")); process = child
            } catch { kill(child, SIGKILL); _ = try? wait(child); throw error }
        }
        if let process {
            let status = try wait(process)
            try locked(directory) {
                if try members(process).isEmpty {
                    try FileManager.default.removeItem(at: scope.appendingPathComponent("children/\(process)"))
                }
            }
            exit(status)
        }
        guard fields[1] == "start" else { return }
        var input = pollfd(fd: STDIN_FILENO, events: Int16(POLLIN | POLLHUP), revents: 0)
        while poll(&input, 1, 15_000) > 0 {
            var byte: UInt8 = 0
            if read(STDIN_FILENO, &byte, 1) <= 0 { break }
        }
        try locked(directory) { try cleanup(scope) }
    }
}
