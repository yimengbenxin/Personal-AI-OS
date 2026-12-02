import Foundation

@main enum AndroidControl {
    static func main() {
        do {
            guard CommandLine.arguments.count == 2, ["status", "start", "acquire", "stop"].contains(CommandLine.arguments[1]) else {
                throw POSIXError(.EINVAL)
            }
            let directory = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/Yimi/Android")
            let action = CommandLine.arguments[1]
            let data = try AndroidControlSocket.request(action, directory: directory, acquired: action == "acquire" ? { response in
                try FileHandle.standardOutput.write(contentsOf: response + Data([10]))
                return String(decoding: FileHandle.standardInput.readDataToEndOfFile(), as: UTF8.self).contains("release")
            } : nil)
            let response = try JSONSerialization.jsonObject(with: data) as? [String: Any]
            if let error = response?["error"] as? String { throw NSError(domain: "YimiAndroid", code: 1, userInfo: [NSLocalizedDescriptionKey: error]) }
            guard response?["schema"] as? String == "paios.mac-android.v1" else { throw CocoaError(.fileReadCorruptFile) }
            if action != "acquire" { try FileHandle.standardOutput.write(contentsOf: data) }
        } catch { fputs("手机执行器不在线：\(error.localizedDescription)\n", stderr); exit(1) }
    }
}
