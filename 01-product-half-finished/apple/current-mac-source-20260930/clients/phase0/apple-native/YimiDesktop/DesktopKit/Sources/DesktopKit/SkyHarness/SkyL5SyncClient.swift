import Foundation

final class SkyNoRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

struct SkyL5SyncClient: SkyL5SyncPort {
    let session: URLSession
    let pairing: @Sendable () async -> (origin: String, token: String)?

    init(configuration: URLSessionConfiguration = .ephemeral,
         pairing: @escaping @Sendable () async -> (String, String)?) {
        session = URLSession(configuration: configuration, delegate: SkyNoRedirect(), delegateQueue: nil)
        self.pairing = pairing
    }

    private struct Ack: Decodable { let raw_ref: String }
    private struct MediaAck: Decodable { let event: Ack }

    func upload(_ chunk: SkyHarnessMediaChunkPayload, to endpoint: String) async throws -> String {
        try await post(chunk, endpoint, MediaAck.self).event.raw_ref
    }

    func publish(_ event: SkyHarnessEvent, to endpoint: String) async throws -> String {
        try await post(event, endpoint, Ack.self).raw_ref
    }

    private func post<T: Decodable>(_ body: some Encodable, _ endpoint: String, _ type: T.Type) async throws -> T {
        guard let credentials = await pairing(), let url = URL(string: credentials.origin + endpoint),
              url.scheme == "https" else { throw SkyFailure.sync }
        var request = URLRequest(url: url, timeoutInterval: 10)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer " + credentials.token, forHTTPHeaderField: "Authorization")
        do {
            request.httpBody = try JSONEncoder().encode(body)
            let (data, response) = try await session.data(for: request)
            guard (response as? HTTPURLResponse)?.statusCode == 202 else { throw SkyFailure.sync }
            return try JSONDecoder().decode(type, from: data)
        } catch { throw SkyFailure.sync }
    }
}
