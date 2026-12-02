import ApplicationServices
@main enum WriteAX {
    static func main() { run("ax-write <search|input> <exact-AXTextArea-title> <text>", counts: [3]) { args in
        try require(["search", "input"].contains(args[0]), "Expected search or input")
        try require(!args[1].isEmpty && (args[0] == "search" ? args[1] == "搜索" : args[1] != "搜索"), "Invalid AXTextArea title")
        guard let input = try axWindows(try front()).flatMap(descendants).first(where: {
            string($0, kAXRoleAttribute) == kAXTextAreaRole && string($0, kAXTitleAttribute) == args[1]
        }) else { throw Failure.message("AXTextArea not found") }
        let status = AXUIElementSetAttributeValue(input, kAXValueAttribute as CFString, args[2] as CFString)
        try require(status == .success, "AX write failed (\(status.rawValue))")
        return ["target": args[0], "title": args[1], "text": args[2]]
    } }
}
