import Foundation
import Darwin

// The app alone holds the pipe writer. Its death revokes the whole process tree.
func supervise() throws {
    let child = Process()
    child.executableURL = URL(fileURLWithPath: CommandLine.arguments[2])
    child.arguments = Array(CommandLine.arguments.dropFirst(3))
    child.standardInput = FileHandle.nullDevice
    try child.run()
    defer {
        var owned: Set<Int32> = child.isRunning ? [child.processIdentifier] : []
        for pid in owned { kill(pid, SIGSTOP) }
        while !owned.isEmpty {
            let pipe = Pipe(), ps = Process()
            ps.executableURL = URL(fileURLWithPath: "/bin/ps")
            ps.arguments = ["-axo", "pid=,ppid="]; ps.standardOutput = pipe
            do { try ps.run() } catch {
                kill(child.processIdentifier, SIGKILL); child.waitUntilExit()
                fputs("Cannot enumerate owned SSH children: \(error.localizedDescription)\n", stderr); exit(1)
            }
            let data = pipe.fileHandleForReading.readDataToEndOfFile(); ps.waitUntilExit()
            guard ps.terminationStatus == 0 else {
                kill(child.processIdentifier, SIGKILL); child.waitUntilExit()
                fputs("Cannot enumerate owned SSH children\n", stderr); exit(1)
            }
            let rows = String(decoding: data, as: UTF8.self).split(separator: "\n")
                .map { $0.split(whereSeparator: { $0.isWhitespace }).compactMap { Int32($0) } }
            let added = rows.filter { $0.count == 2 && owned.contains($0[1]) && !owned.contains($0[0]) }.map { $0[0] }
            if added.isEmpty { break }
            for pid in added { kill(pid, SIGSTOP); owned.insert(pid) }
        }
        for pid in owned { kill(pid, SIGKILL) }
        child.waitUntilExit()
    }
    var input = pollfd(fd: STDIN_FILENO, events: Int16(POLLIN | POLLHUP), revents: 0)
    while child.isRunning {
        let result = poll(&input, 1, 100)
        if result < 0 {
            if errno == EINTR { continue }
            throw POSIXError(POSIXErrorCode(rawValue: errno)!)
        }
        if result > 0 {
            var byte: UInt8 = 0
            if read(STDIN_FILENO, &byte, 1) <= 0 { return }
        }
    }
    throw CocoaError(.executableRuntimeMismatch)
}

@main struct OwnerSSHAudit {
    static var trashBin: String {
        URL(fileURLWithPath: CommandLine.arguments[0]).deletingLastPathComponent().appendingPathComponent("owner-ssh-bin").path
    }

    static func trash(_ arguments: ArraySlice<String>) -> Int32 {
        var paths: [String] = [], options = true, force = false, failed = false
        for argument in arguments {
            if options && argument == "--" { options = false; continue }
            if options && argument.hasPrefix("-") && argument != "-" {
                force = force || argument == "--force" || (!argument.hasPrefix("--") && argument.dropFirst().contains("f"))
                continue
            }
            paths.append(argument)
        }
        if paths.isEmpty && !force { fputs("rm: missing operand\n", stderr); return 1 }
        for path in paths {
            if path.isEmpty {
                if !force { fputs("rm: empty path\n", stderr); failed = true }
                continue
            }
            let name = path.split(separator: "/").last
            if name == "." || name == ".." {
                fputs("rm: \(path): cannot remove . or ..\n", stderr); failed = true
                continue
            }
            do {
                var components = URLComponents()
                components.scheme = "file"
                components.host = ""
                components.path = path.hasPrefix("/") ? path : FileManager.default.currentDirectoryPath + "/" + path
                let source = components.url!
                #if OWNER_SSH_TEST_TRASH
                let destination = URL(fileURLWithPath: ProcessInfo.processInfo.environment["OWNER_SSH_TEST_TRASH"]!).appendingPathComponent(source.lastPathComponent)
                try FileManager.default.moveItem(at: source, to: destination)
                #else
                try FileManager.default.trashItem(at: source, resultingItemURL: nil)
                #endif
                print(path)
            } catch {
                let failure = error as NSError
                if force && failure.domain == NSCocoaErrorDomain && [NSFileNoSuchFileError, NSFileReadNoSuchFileError].contains(failure.code) { continue }
                fputs("rm: \(path): \(error.localizedDescription)\n", stderr); failed = true
            }
        }
        return failed ? 1 : 0
    }

    static func child(_ directory: URL, _ scope: URL, _ command: String) throws -> Int32 {
        guard setsid() == getpid() else { throw OwnerExecScope.Refusal(code: "EXEC_SCOPE_UNAVAILABLE") }
        try OwnerExecScope.locked(directory) {
            let record = scope.appendingPathComponent("children/\(getpid())")
            guard !FileManager.default.fileExists(atPath: scope.appendingPathComponent("revoked").path),
                  FileManager.default.fileExists(atPath: record.path),
                  try String(contentsOf: record, encoding: .utf8) == OwnerExecScope.birth(getpid()) else {
                throw OwnerExecScope.Refusal(code: "EXEC_SCOPE_REVOKED")
            }
            let root = try String(contentsOf: scope.appendingPathComponent("root"), encoding: .utf8).split(separator: " ")
            guard root.count == 2, let pid = pid_t(root[0]), OwnerExecScope.birth(pid) == String(root[1]) else {
                throw OwnerExecScope.Refusal(code: "EXEC_SCOPE_UNAVAILABLE")
            }
        }
        setenv("PATH", trashBin + ":" + (ProcessInfo.processInfo.environment["PATH"] ?? ""), 1)
        let pipe = Pipe(), drained = DispatchGroup()
        let pid: pid_t
        do { pid = try OwnerExecScope.spawn(["/bin/bash", "-c", command], output: pipe.fileHandleForWriting.fileDescriptor) }
        catch {
            result(started: false, state: "failed", status: nil, reason: "EXEC_SCOPE_UNAVAILABLE")
            throw error
        }
        pipe.fileHandleForWriting.closeFile()
        drained.enter()
        DispatchQueue.global().async {
            defer { drained.leave() }
            while true {
                let data = pipe.fileHandleForReading.availableData
                if data.isEmpty { return }
                frame(["type": "output", "data": data.base64EncodedString()])
            }
        }
        // A wait or cleanup failure leaves no result; transport status cannot confirm the command outcome.
        let status = try OwnerExecScope.wait(pid)
        try OwnerExecScope.stop(getpid(), except: getpid())
        drained.wait()
        result(started: true, state: status == 0 ? "succeeded" : "failed", status: status, reason: nil)
        return status
    }

    static func frame(_ value: [String: Any]) {
        // One reader owns all output frames; the result follows its completed drain.
        let data = try! JSONSerialization.data(withJSONObject: value) + Data([10])
        FileHandle.standardOutput.write(data)
    }

    static func result(started: Bool, state: String, status: Int32?, reason: String?) {
        frame(["type": "result", "started": started, "state": state,
               "exit_status": status.map { $0 as Any } ?? NSNull(), "reason_code": reason.map { $0 as Any } ?? NSNull()])
    }

static func main() {
if URL(fileURLWithPath: CommandLine.arguments[0]).lastPathComponent == "rm" {
    exit(trash(CommandLine.arguments.dropFirst()))
}
if CommandLine.arguments.dropFirst().first == "--supervise" {
    do { try supervise(); exit(0) }
    catch { fputs("SSH supervisor failed: \(error.localizedDescription)\n", stderr); exit(1) }
}

if CommandLine.arguments.dropFirst().first == "--scope-child" {
    guard CommandLine.arguments.count == 5 else { OwnerExecScope.fail("EXEC_SCOPE_PROTOCOL_INVALID") }
    do { exit(try child(URL(fileURLWithPath: CommandLine.arguments[2]),
                                      URL(fileURLWithPath: CommandLine.arguments[3]), CommandLine.arguments[4])) }
    catch let refusal as OwnerExecScope.Refusal { OwnerExecScope.fail(refusal.code) }
    catch { OwnerExecScope.fail("EXEC_SCOPE_CLEANUP_UNCONFIRMED") }
}

// Record command requests, never stdout/stderr. A failed audit prevents execution.
do {
    let command = ProcessInfo.processInfo.environment["SSH_ORIGINAL_COMMAND"] ?? ""
    let path = CommandLine.arguments[1]
    if command.hasPrefix("workshop-scope") {
        guard CommandLine.arguments.count == 3 else { OwnerExecScope.fail("EXEC_SCOPE_PROTOCOL_INVALID") }
        let directory = URL(fileURLWithPath: path).deletingLastPathComponent().appendingPathComponent("exec-scopes")
        do { try OwnerExecScope.dispatch(command, directory: directory, identity: CommandLine.arguments[2]); exit(0) }
        catch let refusal as OwnerExecScope.Refusal { OwnerExecScope.fail(refusal.code) }
        catch { OwnerExecScope.fail("EXEC_SCOPE_CLEANUP_UNCONFIRMED") }
    }
    let descriptor = open(path, O_WRONLY | O_CREAT | O_APPEND, 0o600)
    guard descriptor >= 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno)!) }
    let data = try JSONSerialization.data(withJSONObject: ["at": ISO8601DateFormatter().string(from: Date()), "command": command]) + Data([10])
    guard data.withUnsafeBytes({ write(descriptor, $0.baseAddress, $0.count) }) == data.count else { throw POSIXError(.EIO) }
    close(descriptor)
    let shell = String(cString: getpwuid(getuid())!.pointee.pw_shell)
    let quotedBin = trashBin.replacingOccurrences(of: "'", with: "'\\''")
    let arguments: [UnsafeMutablePointer<CChar>?] = [shell, "-lc", "export PATH='\(quotedBin)':\"$PATH\"\n" + command].map { $0.withCString { strdup($0) } } + [nil]
    arguments.withUnsafeBufferPointer { execv(shell, $0.baseAddress!) }
    throw POSIXError(POSIXErrorCode(rawValue: errno)!)
} catch {
    fputs("SSH command audit or execution failed: \(error.localizedDescription)\n", stderr); exit(1)
}
}
}
