import Foundation
import os

actor QwenFlashVisionAdapter: SkyVisionTransportPort {
    private static let log = Logger(subsystem: "ai.yimi.desktop", category: "SkyHarness")
    private let model: String
    private let thinkingBudget: Int
    private let transport: @Sendable (URLRequest) async throws -> (Data, URLResponse)
    private var endpoint: URL?
    private var authHeader = ""

    init(model: String = "qwen3.8-flash", thinkingBudget: Int = 64,
         transport: @escaping @Sendable (URLRequest) async throws -> (Data, URLResponse) = {
             try await DashScopeRealtimeWS.session.data(for: $0)
         }) {
        self.model = model
        self.thinkingBudget = thinkingBudget
        self.transport = transport
    }

    func configure(_ launch: SkyHarnessLaunchContract, token: String) throws {
        let url = try DashScopeRealtimeWS.validatedURL(launch.model_grant.realtime_url)
        var components = URLComponents()
        components.scheme = "https"
        components.host = url.host
        components.path = "/compatible-mode/v1/chat/completions"
        guard let endpoint = components.url else { throw SkyFailure.invalid }
        self.endpoint = endpoint
        authHeader = "Bearer " + token
    }

    private struct Response: Decodable {
        struct Choice: Decodable {
            struct Message: Decodable {
                struct Call: Decodable {
                    struct Function: Decodable {
                        let name, arguments: String
                    }
                    let id: String
                    let function: Function
                }
                let tool_calls: [Call]?
                let content: String?
            }
            let message: Message
        }
        let choices: [Choice]
    }

    func infer(_ request: SkyVisionTurnRequest) async throws -> SkyVisionTurnResult {
        guard let endpoint else { throw SkyFailure.realtime }
        var post = URLRequest(url: endpoint, timeoutInterval: 25)
        post.httpMethod = "POST"
        post.setValue(authHeader, forHTTPHeaderField: "Authorization")
        post.setValue("application/json", forHTTPHeaderField: "Content-Type")

        func cached(_ role: String, _ text: String) -> [String: Any] {
            ["role": role, "content": [["type": "text", "text": text, "cache_control": ["type": "ephemeral"]]]]
        }
        let image = "data:image/jpeg;base64," + request.jpeg.base64EncodedString()
        let messages: [[String: Any]] = [
            cached("system", request.instructions),
            cached("user", "CONFIRMED_HISTORY\n" + request.history.joined(separator: "\n")),
            ["role": "user", "content": [
                ["type": "text", "text": request.prompt],
                ["type": "image_url", "image_url": ["url": image]]
            ]]
        ]
        let body: [String: Any] = [
            "model": model,
            "temperature": 0,
            "max_tokens": 512,
            "enable_thinking": true,
            "thinking_budget": thinkingBudget,
            "tools": [SkyDesktopAction.chatToolSchema],
            "messages": messages
        ]
        post.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, response) = try await transport(post)
        let status = (response as? HTTPURLResponse)?.statusCode ?? -1
        guard status == 200 else {
            Self.log.error("vision flash http error: \(status, privacy: .public)")
            throw SkyFailure.realtime
        }
        let reply = try JSONDecoder().decode(Response.self, from: data)
        guard let message = reply.choices.first?.message else { return .empty }
        let text = message.content?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let call = message.tool_calls?.first(where: { $0.function.name == "desktop_action" }) {
            return .action(callID: call.id, arguments: call.function.arguments, text: text)
        }
        guard let text, !text.isEmpty else { return .empty }
        return .transcript(text)
    }

    func close() {
        endpoint = nil
        authHeader.removeAll()
    }
}
