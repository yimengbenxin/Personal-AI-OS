import AppKit

@main enum ReadAX {
    static func main() { run("ax-read", counts: [0]) { _ in
        let output = try windows(wechat()).filter { ($0[kCGWindowLayer as String] as? Int) == 0 }
            .enumerated().map { index, window in try chatObservation(window).merging(["ax_window": index]) { _, new in new } }
        return ["windows": output, "content_exposed": output.contains { $0["content_exposed"] as? Bool == true }]
    } }
}
