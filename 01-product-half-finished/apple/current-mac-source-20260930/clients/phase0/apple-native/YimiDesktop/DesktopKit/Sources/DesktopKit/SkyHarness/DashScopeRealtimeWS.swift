import Foundation

actor DashScopeRealtimeWS {
    struct Incoming: Decodable, Sendable {
        struct Failure: Decodable { let message: String? }
        let type: String, error: Failure?
        let delta, transcript, name, call_id, arguments: String?

        var audio: Data {
            get throws {
                guard let delta, let pcm = Data(base64Encoded: delta) else { throw SkyFailure.realtime }
                return pcm
            }
        }
    }

    static let session = URLSession(configuration: .ephemeral, delegate: SkyNoRedirect(), delegateQueue: nil)
    static var vad: [String: Any] {
        ["type": "semantic_vad", "create_response": false, "interrupt_response": true]
    }

    static func audioSession(voice: String, instructions: String) -> [String: Any] {
        [
            "modalities": ["text", "audio"], "smooth_output": false, "instructions": instructions,
            "audio": ["input": ["format": ["type": "pcm", "sample_rate": 16000]],
                      "output": ["voice": voice, "format": ["type": "pcm", "sample_rate": 24000]]],
            "input_audio_transcription": ["model": "qwen3-asr-flash-realtime"],
            "turn_detection": vad
        ]
    }

    static func message(_ text: String) -> [String: Any] {
        ["type": "conversation.item.create", "item": ["type": "message", "role": "user",
            "content": [["type": "input_text", "text": text]]]]
    }

    static func validatedURL(_ address: String) throws -> URL {
        guard let url = URL(string: address), url.scheme == "wss", url.host?.isEmpty == false,
              url.user == nil, url.password == nil else { throw SkyFailure.invalid }
        return url
    }

    private let socket: @Sendable (URLRequest) -> URLSessionWebSocketTask
    private let writes = WriteGate()
    private var task: URLSessionWebSocketTask?

    init(socket: @escaping @Sendable (URLRequest) -> URLSessionWebSocketTask = {
        DashScopeRealtimeWS.session.webSocketTask(with: $0)
    }) {
        self.socket = socket
    }

    func connect(_ address: String, token: String) throws -> AsyncThrowingStream<Incoming, Error> {
        var request = URLRequest(url: try Self.validatedURL(address), timeoutInterval: 15)
        request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
        let ws = socket(request)
        task = ws
        ws.maximumMessageSize = 16 * 1024 * 1024
        ws.resume()
        return AsyncThrowingStream(unfolding: {
            let data: Data
            switch try await ws.receive() {
            case .string(let text): data = Data(text.utf8)
            case .data(let bytes): data = bytes
            @unknown default: throw SkyFailure.realtime
            }
            try Task.checkCancellation()
            return try JSONDecoder().decode(Incoming.self, from: data)
        })
    }

    // Keep JSON and the live image admission check on the calling adapter's actor.
    func write(_ events: [[String: Any]], allowImage: () -> Bool = { true },
               isolation: isolated (any Actor) = #isolation) async throws {
        guard !events.isEmpty else { return }
        guard let task = await self.task else { throw SkyFailure.realtime }
        let ticket = UUID()
        try await writes.acquire(ticket)
        do {
            for var event in events {
                try Task.checkCancellation()
                if event["type"] as? String == "input_image_buffer.append", !allowImage() { continue }
                event["event_id"] = "event_" + UUID().uuidString
                let data = try JSONSerialization.data(withJSONObject: event)
                try await task.send(.string(String(decoding: data, as: UTF8.self)))
            }
        } catch {
            await writes.release(ticket)
            throw SkyFailure.realtime
        }
        await writes.release(ticket)
    }

    func close() {
        task?.cancel(with: .goingAway, reason: nil)
        task = nil
    }
}
