import AppKit
import Combine
import CryptoKit
import Foundation
import LocalAuthentication
import SwiftUI
import Vision
import XCTest

@MainActor final class DesktopDeliveryTests: XCTestCase {
    private func model() throws -> (DesktopAppModel, URL) {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        return (try DesktopAppModel(desktop: FakeDesktopControl(), storeURL: root), root)
    }
    private func consumer() throws -> AssistantCentralTextConsumer {
        var value = AssistantCentralTextConsumer()
        try value.reset(binding: CentralTransportBinding(sessionID: "delivery-test", deviceID: "mac-test", connectionEpoch: "1",
            expectedGatewayIdentity: "gateway", maxPacketBytes: 12288))
        return value
    }
    private func packet(_ fields: [String: Any]) throws -> CentralTextPacket {
        var fields = fields
        fields["schema_version"] = "paios.central.text-envelope.v1"; fields["session_id"] = "delivery-test"
        return try AssistantCentralTextWire.decode(JSONSerialization.data(withJSONObject: fields))
    }
    func testPairedMacReceivesSendConfirmationAndClearsItWithItsSession() async throws {
        let (model, root) = try model(); defer { try? FileManager.default.removeItem(at: root) }
        let id = "01900000-0000-7000-8000-000000000001"
        let confirmationID = String(repeating: "b", count: 64)
        let governance = RealtimeWireGovernance(purposeScopes: ["personal_assistant"], consentRecordRefs: [id], policyDecisionRefs: [id], purposeTokenRefs: [id], capabilityGrantRefs: [id])
        var pairing = RealtimeDevicePairing(schema: RealtimeDevicePairing.schema, origin: "https://example.test", deviceID: id,
            userID: "01900000-0000-7000-8000-000000000002", token: "test-pairing-token-00000000", governance: governance,
            media: ["data"], pairedAt: "2026-10-17T00:00:00Z", deviceType: "mac", capabilities: ["display", "chat_ui", "desktop_tools"])
        model.pairing = pairing
        var state = try consumer()
        try state.accept(packet(["operation": "voice_confirmations", "confirmations": [
            ["confirmation_id": confirmationID, "event_id": "d:" + String(repeating: "a", count: 64), "expires_in_ms": 60000, "kind": "native_approval", "purpose": "send", "text": "发给小明：你好。要发送吗？"]]]))
        await model.accept(state)
        XCTAssertTrue(model.canConfirmVoice); XCTAssertEqual(model.voiceConfirmations.first?.purpose, "send")
        XCTAssertEqual(model.voiceConfirmations.map(\.id), [confirmationID])
        pairing.capabilities?.append("owner_unlock"); model.pairing = pairing
        await model.accept(state)
        XCTAssertTrue(model.canConfirmVoice); XCTAssertEqual(model.voiceConfirmations.first?.purpose, "send")
        XCTAssertEqual(model.voiceConfirmations.map(\.id), [confirmationID])
        try state.accept(packet(["operation": "rejected", "request_operation": "voice_confirm", "control_id": NSNull(),
            "event_id": NSNull(), "processed_event_id": NSNull(), "error_code": "VOICE_CONFIRMATION_ALREADY_DECIDED"]))
        await model.accept(state)
        XCTAssertEqual(model.voiceConfirmationError, DesktopUserFacingError.code("VOICE_CONFIRMATION_ALREADY_DECIDED"), "the Mac shows the shared refusal")
        try state.accept(packet(["operation": "voice_confirmation_decided", "confirmation_id": confirmationID, "choice": "approve"]))
        await model.accept(state)
        XCTAssertTrue(model.voiceConfirmations.isEmpty)
        XCTAssertNil(model.voiceConfirmationError, "a decided confirmation clears the refusal on the Mac too")
        model.session = AssistantSessionCoordinator(bootstrapProvider: ReconnectBootstrap(), realtime: LiveKitSessionAdapter(roomOperator: ReconnectRoom()),
            mediaPermissions: DesktopMediaPermissionProvider(), locationService: DesktopLocationProvider(), receipts: AppleReceiptStore(),
            ownerDataPairing: { nil }, localWakeCapture: ({}, {}), careIdentity: { nil })
        await model.confirmVoice(confirmationID)
        let localFailure = try XCTUnwrap(model.voiceConfirmationError)
        await model.accept(state)
        XCTAssertEqual(model.voiceConfirmationError, localFailure, "an unchanged shared nil keeps the local send failure")
        model.beginCentralSession()
        XCTAssertTrue(model.voiceConfirmations.isEmpty); XCTAssertTrue(model.confirmingVoice.isEmpty)
    }
    func testMacPayButtonReturnsToTheSnapshotAfterAFailedReceiptALostReplyAndADetach() async throws {
        let (app, root) = try model(); defer { try? FileManager.default.removeItem(at: root) }
        let payment = app.payment
        var outcome = "refused"
        payment.send = { [self] _, id in
            if outcome == "lost" { throw AssistantPaymentChannelError.timeout }
            var reply: [String: Any] = ["operation": "payment_receipt", "control_id": id, "ok": outcome == "accepted"]
            if outcome == "refused" { reply["error_code"] = "PAYMENT_TERMINAL_LOCKED" }
            return try packet(reply)
        }
        let fixtures = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("PersonalAIOSPhase0/OpenSource/apple-health-exporter/app/Tests/Fixtures/PaymentRound3/payment_cards.json")
        var fields = try XCTUnwrap((JSONSerialization.jsonObject(with: Data(contentsOf: fixtures)) as? [String: Any])?["cards"] as? [[String: Any]])[0]
        fields["state"] = "awaiting_owner"
        let card = try JSONDecoder().decode(CentralPaymentCard.self, from: JSONSerialization.data(withJSONObject: fields))
        payment.receive(.attached(CentralTransportBinding(sessionID: "delivery-test", deviceID: "mac-test", connectionEpoch: "1",
            expectedGatewayIdentity: "gateway", maxPacketBytes: 12288)))
        for (result, stillSubmitted) in [("refused", false), ("lost", false), ("accepted", true)] {
            outcome = result
            await payment.decide(card, pay: false)
            XCTAssertEqual(payment.submitted.contains(card.id), stillSubmitted, result)
        }
        payment.receive(.detached)
        XCTAssertTrue(payment.submitted.isEmpty, "A detach hands the buttons back to the next snapshot")
    }
    func testUnavailableTypedSendIsOnItsMessageAndKeepsLaterDraft() async throws {
        let (model, root) = try model(); defer { try? FileManager.default.removeItem(at: root) }
        model.composer.text = "帮我整理发票"
        await model.send()
        let item = try XCTUnwrap(model.timeline.first)
        XCTAssertEqual(item.text, "帮我整理发票"); XCTAssertEqual(item.delivery, .failed)
        XCTAssertTrue(model.canRetry(item)); XCTAssertTrue(model.composer.text.isEmpty)
        model.composer.text = "下一句话"
        await model.retry(item)
        XCTAssertEqual(model.composer.text, "下一句话"); XCTAssertEqual(model.timeline.count, 1)
        XCTAssertEqual(model.error, "暂时无法发送，请连接后重试。")
    }
    func testAuthoritativeAcceptanceSettlesRowAndCannotBeReplacedByStaleFailure() async throws {
        let (model, root) = try model(); defer { try? FileManager.default.removeItem(at: root) }
        model.composer.text = "记下明天的安排"; await model.send()
        let item = try XCTUnwrap(model.timeline.first), eventID = String(item.id.dropFirst(3))
        var state = try consumer()
        _ = try state.beginSubmit(eventID: eventID, capturedAt: "2026-10-16T17:00:00.000Z", text: item.text)
        await model.accept(state)
        XCTAssertEqual(model.timeline.first?.delivery, .sending, "in flight shows 发送中")
        XCTAssertFalse(model.canRetry(try XCTUnwrap(model.timeline.first)), "nothing to retry while Core is still sending")
        var rejected = state
        try rejected.accept(packet(["operation": "rejected", "request_operation": "submit", "event_id": eventID,
            "control_id": NSNull(), "processed_event_id": NSNull(),
            "error_code": "ADMISSION_CAPACITY_EXCEEDED"]))
        model.error = "连接已中断，请重新连接。"
        try state.accept(packet(["operation": "accepted", "event_id": eventID,
            "processed_event_id": "d:" + String(repeating: "a", count: 64),
            "admission": ["state": "accepted", "run_id": NSNull(), "idempotency_key": "paios:" + String(repeating: "b", count: 64)]]))
        await model.accept(state)
        XCTAssertNil(model.timeline.first?.delivery)
        XCTAssertEqual(model.error, "连接已中断，请重新连接。", "one row's acceptance does not clear an unrelated error")
        await model.accept(rejected)
        XCTAssertNil(model.timeline.first?.delivery)
        XCTAssertFalse(model.canRetry(item))
    }
    func testRecoveredConnectionCannotReceiveErrorFromSuspendedFailedSnapshot() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let control = FakeDesktopControl(), model = try DesktopAppModel(desktop: control, storeURL: root)
        let stopping = expectation(description: "old snapshot awaits desktop stop"), recovered = expectation(description: "new active snapshot")
        let release = AsyncStream<Void>.makeStream()
        await control.setStopBarrier { stopping.fulfill(); for await _ in release.stream { break } }
        let stale = Task { await model.accept(AssistantSessionSnapshot(state: .failed(code: "network"), revision: 1,
            isRestoringPendingStop: false, hasPendingStop: false, pendingStopRecoveryFailed: false)) }
        await fulfillment(of: [stopping], timeout: 2)
        let subscription = model.$connected.filter { $0 }.sink { _ in recovered.fulfill() }
        let active = Task { await model.accept(AssistantSessionSnapshot(state: .active(encryptionActive: true), revision: 2,
            isRestoringPendingStop: false, hasPendingStop: false, pendingStopRecoveryFailed: false)) }
        await fulfillment(of: [recovered], timeout: 2)
        release.continuation.yield(()); await stale.value; await active.value; subscription.cancel()
        XCTAssertTrue(model.connected); XCTAssertNil(model.error)
    }
    func testVoiceSendFailureCreatesRetryableTranscriptOutsideComposer() async throws {
        let (model, root) = try model(); defer { try? FileManager.default.removeItem(at: root) }
        let digest = String(repeating: "a", count: 64)
        let candidate = CentralVoiceCandidate(candidateRef: "candidate", candidateRevision: digest, windowRef: "window",
            selectedInputSHA256: digest, transcript: "帮我看看这个文件", transcriptSHA256: digest)
        await model.sendVoice(candidate, eventID: "voice-test")
        let item = try XCTUnwrap(model.timeline.first)
        XCTAssertEqual(item.text, candidate.transcript); XCTAssertEqual(item.via, "ptt")
        XCTAssertEqual(item.delivery, .failed); XCTAssertTrue(model.canRetry(item))
        XCTAssertTrue(model.composer.text.isEmpty); XCTAssertEqual(model.voiceFeedback, DesktopAppModel.voiceNotSent)
    }
    private func sentVoice(_ eventID: String, transcript: String) throws -> AssistantCentralTextConsumer {
        var value = try consumer()
        let digest = String(repeating: "a", count: 64)
        func status(_ source: String, _ extra: [String: Any] = [:]) throws -> CentralTextPacket {
            try packet(["operation": "voice_status", "operation_id": "voice-1", "source_status": source].merging(extra) { $1 })
        }
        _ = try value.beginVoice(operationID: "voice-1")
        try value.accept(status("recording")); _ = try value.commitVoice()
        try value.accept(status("pending", ["event_id": eventID]))
        try value.accept(status("candidates", ["candidates": [["candidate_ref": "voice-candidate:one", "candidate_revision": digest,
            "window_ref": "voice-window:one", "selected_input_sha256": digest, "authorization": "unknown", "kind": "transcript",
            "transcript": transcript, "transcript_sha256": digest]]]))
        _ = try value.sendVoice(XCTUnwrap(value.voiceTurn.candidates.first))
        return value
    }
    func testInFlightVoiceShowsSendingAndUnknownOutcomeIsTerminalWithTextResend() async throws {
        let (model, root) = try model(); defer { try? FileManager.default.removeItem(at: root) }
        let digest = String(repeating: "a", count: 64)
        await model.sendVoice(CentralVoiceCandidate(candidateRef: "voice-candidate:one", candidateRevision: digest, windowRef: "voice-window:one",
            selectedInputSHA256: digest, transcript: "帮我看看这个文件", transcriptSHA256: digest), eventID: "voice-event")
        var state = try sentVoice("voice-event", transcript: "帮我看看这个文件")
        await model.accept(state)
        let row = { try XCTUnwrap(model.timeline.first { $0.submissionEventID == "voice-event" }) }
        XCTAssertEqual(try row().delivery, .sending); XCTAssertFalse(model.canRetry(try row()))
        state.voiceSendUnconfirmed()
        await model.accept(state)
        XCTAssertEqual(try row().delivery, .unconfirmed); XCTAssertTrue(model.canRetry(try row()))
        XCTAssertEqual(model.voiceFeedback, DesktopAppModel.voiceUnconfirmed)
        XCTAssertTrue(try state.canBeginSubmit, "the unknown outcome never holds the next request")
    }
    private func activeSnapshot(_ revision: UInt64) -> AssistantSessionSnapshot {
        AssistantSessionSnapshot(state: .active(encryptionActive: true), revision: revision,
            isRestoringPendingStop: false, hasPendingStop: false, pendingStopRecoveryFailed: false)
    }
    /// Regression: a hold-to-talk failure was reported in `error`, and the next active snapshot (the
    /// microphone settling publishes one) cleared it before anyone saw it. Only a new connection clears the error.
    func testALaterActiveSnapshotKeepsAVoiceError() async throws {
        let (model, root) = try model(); defer { try? FileManager.default.removeItem(at: root) }
        await model.accept(activeSnapshot(1))
        XCTAssertTrue(model.connected)
        model.error = "未能发送，请再试一次"
        await model.accept(activeSnapshot(2))
        XCTAssertEqual(model.error, "未能发送，请再试一次")
    }
    /// The released turn stays unsettled (HUD up) while central works, then shows Core's outcome: 没听清 only when
    /// nothing was heard, a plain failure otherwise.
    func testAReleasedTurnShowsItsOutcomeOnlyOnceItHasOne() async throws {
        let (model, root) = try model(); defer { try? FileManager.default.removeItem(at: root) }
        let digest = String(repeating: "a", count: 64)
        func status(_ source: String, _ extra: [String: Any] = [:]) throws -> CentralTextPacket {
            try packet(["operation": "voice_status", "operation_id": "voice-1", "source_status": source].merging(extra) { $1 })
        }
        var state = try consumer()
        _ = try state.beginVoice(operationID: "voice-1")
        try state.accept(status("recording")); _ = try state.commitVoice()
        try state.accept(status("pending", ["event_id": "voice-event"]))
        await model.accept(state)
        XCTAssertFalse(model.voiceSettled, "the HUD stays while central transcribes")
        var silent = state
        try silent.accept(status("candidates", ["candidates": [["candidate_ref": "voice-candidate:one", "candidate_revision": digest,
            "window_ref": "voice-window:one", "selected_input_sha256": digest, "authorization": "unknown", "kind": "transcript",
            "transcript": "", "transcript_sha256": digest]]]))
        await model.accept(silent)
        XCTAssertTrue(model.voiceSettled)
        XCTAssertEqual(model.voiceFeedback, "没听清，请按住再说一次"); XCTAssertEqual(model.voiceNote, "没听清，请按住再说一次")
        model.beginCentralSession()
        var expired = state
        _ = try expired.expireVoice("VOICE_TRANSCRIBE_TIMEOUT")
        await model.accept(expired)
        XCTAssertEqual(model.voiceFeedback, "这句语音没发出去，请按住再说一次", "a failure is not reported as 没听清")
    }
    func testNewSessionKeepsUnacknowledgedRowAndFollowsTheFreshSessionState() async throws {
        let (model, root) = try model(); defer { try? FileManager.default.removeItem(at: root) }
        model.composer.text = "旧会话里的话"; await model.send()
        let old = try XCTUnwrap(model.timeline.first)
        var previous = try consumer()
        _ = try previous.beginSubmit(eventID: String(old.id.dropFirst(3)), capturedAt: "2026-10-16T17:00:00.000Z", text: old.text)
        for _ in 0..<8 { previous.requireExplicitReread() }
        await model.accept(previous)
        XCTAssertEqual(model.timeline.first?.delivery, .sending)
        model.beginCentralSession()
        let kept = try XCTUnwrap(model.timeline.first { $0.id == old.id })
        XCTAssertEqual(kept.delivery, .sending, "unacknowledged, it waits in the outbox"); XCTAssertFalse(model.canRetry(kept))
        model.composer.text = "新会话里的话"; await model.send()
        let fresh = try XCTUnwrap(model.timeline.first { $0.text == "新会话里的话" })
        var next = try consumer()
        _ = try next.beginSubmit(eventID: String(fresh.id.dropFirst(3)), capturedAt: "2026-10-16T17:01:00.000Z", text: fresh.text)
        XCTAssertLessThan(next.revision, previous.revision)
        await model.accept(next)
        XCTAssertEqual(model.timeline.first { $0.id == fresh.id }?.delivery, .sending, "the new session's first updates are not dropped as stale")
        XCTAssertEqual(model.timeline.first { $0.id == old.id }?.delivery, .sending, "the new session never claims the old request")
    }
    func testTypedAndVoiceQueueAcknowledgementDoesNotOfferRetryAndSettlesOnDispatch() async throws {
        for voice in [false, true] {
            let (model, root) = try model(); defer { try? FileManager.default.removeItem(at: root) }
            if voice {
                let digest = String(repeating: "a", count: 64)
                await model.sendVoice(CentralVoiceCandidate(candidateRef: "voice-candidate:one", candidateRevision: digest,
                    windowRef: "voice-window:one", selectedInputSHA256: digest, transcript: "下一句", transcriptSHA256: digest), eventID: "voice-event")
            } else { model.composer.text = "下一句"; await model.send() }
            let item = try XCTUnwrap(model.timeline.first), event = item.submissionEventID ?? String(item.id.dropFirst(3))
            var state = voice ? try sentVoice(event, transcript: item.text) : try consumer()
            if !voice { _ = try state.beginSubmit(eventID: event, capturedAt: "2026-10-16T17:00:00.000Z", text: item.text) }
            func admission(_ status: String) throws -> CentralTextPacket {
                try packet(["operation": "accepted", "event_id": event, "processed_event_id": "d-queued",
                    "admission": ["state": status, "run_id": NSNull(), "idempotency_key": "queued-key"]])
            }
            try state.accept(admission("pending")); await model.accept(state)
            let queued = try XCTUnwrap(model.timeline.first)
            XCTAssertTrue(queued.isQueued)
            XCTAssertEqual(queued.deliveryStatus, "排队中 · 她处理完上一句就发")
            XCTAssertFalse(model.canRetry(queued))
            model.beginCentralSession()
            XCTAssertEqual(model.timeline.first?.deliveryStatus, "已接收 · 等待同步处理状态")
            XCTAssertFalse(model.canRetry(try XCTUnwrap(model.timeline.first)))
            try state.accept(admission("accepted")); await model.accept(state)
            XCTAssertNil(model.timeline.first?.deliveryStatus)
            XCTAssertFalse(model.canRetry(try XCTUnwrap(model.timeline.first)))
        }
    }

    func testNativeApprovalRendersWithoutCanConfirmVoiceAndRemoteCardNamesPhone() async throws {
        let (model, root) = try model(); defer { try? FileManager.default.trashItem(at: root, resultingItemURL: nil) }
        let id = "01900000-0000-7000-8000-000000000001"
        let confirmationID = String(repeating: "c", count: 64)
        let governance = RealtimeWireGovernance(purposeScopes: ["personal_assistant"], consentRecordRefs: [id], policyDecisionRefs: [id], purposeTokenRefs: [id], capabilityGrantRefs: [id])
        model.pairing = RealtimeDevicePairing(schema: RealtimeDevicePairing.schema, origin: "https://example.test", deviceID: id,
            userID: id, token: "test-pairing-token-00000000", governance: governance, media: ["data"],
            pairedAt: "2026-10-17T00:00:00Z", deviceType: "mac", capabilities: ["display", "desktop_tools"])
        model.connected = true
        XCTAssertFalse(model.canConfirmVoice)

        var state = try consumer()
        try state.accept(packet(["operation": "voice_confirmations", "confirmations": [
            ["confirmation_id": confirmationID, "event_id": "d:" + String(repeating: "a", count: 64),
             "expires_in_ms": 60000, "kind": "native_approval", "purpose": "send", "text": "发给林可：下午见"]]]))
        await model.accept(state)
        XCTAssertEqual(model.voiceConfirmations.map(\.id), [confirmationID])
        XCTAssertEqual(model.presenceLabel, "等你确认")

        let host = NSHostingView(rootView: DesktopVoiceConfirmationCards(model: model, touchIDAvailable: { false }).frame(width: 400))
        host.layoutSubtreeIfNeeded()
        XCTAssertGreaterThan(host.fittingSize.height, 0, "native_approval card must still render when !canConfirmVoice")

        let remotePhone = CentralPendingConfirmation(confirmation_id: "remote-1", kind: "native_approval",
            text: "付款确认", expires_in_ms: 120000, answer_on: "phone")
        let pngData = try DesktopUIRenderer.png(DesktopConfirmationCard(confirmation: remotePhone).frame(width: 360),
                                                size: CGSize(width: 360, height: 140), scheme: .light)
        let ocr = VNRecognizeTextRequest(); ocr.recognitionLanguages = ["zh-Hans", "en-US"]
        try VNImageRequestHandler(cgImage: XCTUnwrap(NSBitmapImageRep(data: pngData)?.cgImage)).perform([ocr])
        let recognized = (ocr.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined()
        XCTAssertTrue(recognized.contains("请在手机上确认"), "Expected phone guidance in: \(recognized)")
    }

    func testPaymentCancelBypassesRefreshBusyAndExposesCountdownAndResultGuidance() async throws {
        let (app, root) = try model(); defer { try? FileManager.default.trashItem(at: root, resultingItemURL: nil) }
        let payment = app.payment
        payment.touchIDAvailable = false

        let refreshStarted = AsyncStream<Void>.makeStream()
        let releaseRefresh = AsyncStream<Void>.makeStream()
        var canceledIDs: [String] = []
        payment.send = { [self] bytes, id in
            let obj = try XCTUnwrap(JSONSerialization.jsonObject(with: bytes) as? [String: Any])
            let op = obj["operation"] as? String
            if op == "payment_mac_get" {
                refreshStarted.continuation.yield(())
                for await _ in releaseRefresh.stream { break }
                return try packet(["operation": "payment_mac_state", "enabled": false])
            }
            if op == "payment_decide" {
                XCTAssertEqual(obj["decision"] as? String, "cancel")
                if let pid = obj["payment_id"] as? String { canceledIDs.append(pid) }
                return try packet(["operation": "payment_receipt", "control_id": id, "ok": true, "confirmation_surface": "mac"])
            }
            return try packet(["operation": "payment_receipt", "control_id": id, "ok": true])
        }

        let fixtures = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("PersonalAIOSPhase0/OpenSource/apple-health-exporter/app/Tests/Fixtures/PaymentRound3/payment_cards.json")
        var fields = try XCTUnwrap((JSONSerialization.jsonObject(with: Data(contentsOf: fixtures)) as? [String: Any])?["cards"] as? [[String: Any]])[0]
        fields["state"] = "auto_pending"
        fields["auto_in_ms"] = 15000
        fields["delivery"] = "浦东世纪大道 100 号"
        let card = try JSONDecoder().decode(CentralPaymentCard.self, from: JSONSerialization.data(withJSONObject: fields))

        payment.receive(.attached(CentralTransportBinding(sessionID: "delivery-test", deviceID: "mac-test", connectionEpoch: "1",
            expectedGatewayIdentity: "gateway", maxPacketBytes: 12288)))
        var iter = refreshStarted.stream.makeAsyncIterator()
        _ = await iter.next()
        XCTAssertTrue(payment.busy, "refresh() holds busy while payment_mac_get is in flight")

        await payment.decide(card, pay: false)
        XCTAssertEqual(canceledIDs, [card.id], "Cancel must dispatch immediately without waiting for refresh()")
        XCTAssertTrue(payment.submitted.contains(card.id))

        releaseRefresh.continuation.yield(())

        let t0 = Date(timeIntervalSince1970: 1_800_000_000)
        XCTAssertEqual(DesktopPaymentModel.autoPendingRemainingSeconds(autoInMilliseconds: 15000, receivedAt: t0, now: t0.addingTimeInterval(3.2)), 12)
        XCTAssertEqual(DesktopPaymentModel.autoPendingRemainingSeconds(autoInMilliseconds: 15000, receivedAt: t0, now: t0.addingTimeInterval(16)), 0)
        XCTAssertEqual(DesktopPaymentModel.resultLine(.paid, orderCancel: nil), "收银台已显示支付成功")
        XCTAssertEqual(DesktopPaymentModel.resultLine(.cancelled, orderCancel: "failed"), "没有付款 · 平台订单没取消成功，请去平台核对")

        let pngData = try DesktopUIRenderer.png(DesktopPaymentCard(payment: payment, card: card).frame(width: 420),
                                                size: CGSize(width: 420, height: 260), scheme: .light)
        let ocr = VNRecognizeTextRequest(); ocr.recognitionLanguages = ["zh-Hans", "en-US"]
        try VNImageRequestHandler(cgImage: XCTUnwrap(NSBitmapImageRep(data: pngData)?.cgImage)).perform([ocr])
        let recognized = (ocr.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined()
        XCTAssertTrue(recognized.contains("送到"), "Expected delivery line in: \(recognized)")
        XCTAssertTrue(recognized.contains("自动付款"), "Expected auto_pending countdown in: \(recognized)")
        XCTAssertTrue(recognized.localizedCaseInsensitiveContains("iphone"), "Expected non-Touch-ID guidance in: \(recognized)")
    }

    func testCrossDeviceLiveCallCaptionsProjectWithoutLocalMicrophoneMode() async throws {
        let (model, root) = try model(); defer { try? FileManager.default.trashItem(at: root, resultingItemURL: nil) }
        var state = AssistantCentralTextConsumer()
        try state.reset(binding: CentralTransportBinding(sessionID: "delivery-test", deviceID: "mac-test", connectionEpoch: "1",
            expectedGatewayIdentity: "gateway", maxPacketBytes: 12288, callRejoinWindowS: 120))
        try state.accept(packet(["operation": "call_state", "call_id": "glasses-call-1", "state": "live", "mode": "ambient"]))
        try state.accept(packet(["operation": "call_transcript", "call_id": "glasses-call-1", "turn": 0, "role": "user", "text": "帮我看看今天日程", "final": true]))
        XCTAssertNil(state.call.activeMicrophoneMode)
        XCTAssertEqual(state.call.id, "glasses-call-1")
        await model.accept(state)
        XCTAssertTrue(model.timeline.contains { $0.text == "帮我看看今天日程" && $0.callID == "glasses-call-1" })
    }

    func testPaymentCancelSupersedesSuspendedTouchIDAndRegistrationWithoutDispatchingPay() async throws {
        let keyStorage = InMemoryPaymentKeyStorage()
        let payment = DesktopPaymentModel { AssistantPaymentKeys(deviceID: $0, storage: keyStorage) }
        payment.touchIDAvailable = true
        let id = "01900000-0000-7000-8000-000000000001"
        let governance = RealtimeWireGovernance(purposeScopes: ["personal_assistant"], consentRecordRefs: [id], policyDecisionRefs: [id], purposeTokenRefs: [id], capabilityGrantRefs: [id])
        let pairing = RealtimeDevicePairing(schema: RealtimeDevicePairing.schema, origin: "https://example.test", deviceID: id,
            userID: "01900000-0000-7000-8000-000000000002", token: "test-pairing-token-00000000", governance: governance,
            media: ["data"], pairedAt: "2026-10-17T00:00:00Z", deviceType: "mac", capabilities: ["display", "chat_ui", "desktop_tools"])
        let recipientKey = Curve25519.KeyAgreement.PrivateKey()
        let room = ReconnectRoom()
        let coordinator = AssistantSessionCoordinator(bootstrapProvider: ReconnectBootstrap(), realtime: LiveKitSessionAdapter(roomOperator: room),
            mediaPermissions: DesktopMediaPermissionProvider(), locationService: DesktopLocationProvider(), receipts: AppleReceiptStore(),
            contactsSync: AssistantContactsSync(source: DeliveryNoContacts()),
            ownerDataPairing: { pairing }, localWakeCapture: ({}, {}), careIdentity: { nil })
        payment.connect(coordinator, pairing: pairing, recipient: { recipientKey })

        let fixtures = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("PersonalAIOSPhase0/OpenSource/apple-health-exporter/app/Tests/Fixtures/PaymentRound3/payment_cards.json")
        let rawRoot = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: fixtures)) as? [String: Any])
        var cardFields = try XCTUnwrap((rawRoot["cards"] as? [[String: Any]])?.first)
        cardFields["state"] = "awaiting_owner"
        let card = try JSONDecoder().decode(CentralPaymentCard.self, from: JSONSerialization.data(withJSONObject: cardFields))

        let binding = CentralTransportBinding(sessionID: "delivery-test", deviceID: id, connectionEpoch: "1",
            expectedGatewayIdentity: "gateway", maxPacketBytes: 12288)

        // Race 1: Cancel arrives while Touch ID authentication is suspended (even if cancel's network dispatch fails,
        // so card.id leaves `submitted`, the superseded pay attempt still must NOT sign or dispatch).
        let authEntered = AsyncStream<Void>.makeStream()
        let releaseAuth = AsyncStream<Void>.makeStream()
        payment.authenticate = { _ in
            authEntered.continuation.yield(())
            for await _ in releaseAuth.stream { break }
            return LAContext()
        }
        var decisions: [String] = []
        var failCancelOnce = true
        let serverKey = Curve25519.KeyAgreement.PrivateKey()
        let challengeNonce = Data(repeating: 0x22, count: 32).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
        let publishEntered = AsyncStream<Void>.makeStream()
        let releasePublish = AsyncStream<Void>.makeStream()
        var macGetCount = 0

        payment.send = { [self] bytes, reqID in
            let obj = try XCTUnwrap(JSONSerialization.jsonObject(with: bytes) as? [String: Any])
            let op = obj["operation"] as? String
            switch op {
            case "payment_mac_get":
                macGetCount += 1
                return try packet(["operation": "payment_mac_state", "enabled": keyStorage.createdCount > 0])
            case "payment_challenge_get":
                return try packet([
                    "operation": "payment_challenge",
                    "request_id": reqID,
                    "purpose": "mac_payment_publish_key",
                    "nonce": challengeNonce,
                    "expires_in_ms": 60_000,
                    "server_public_key_b64": serverKey.publicKey.rawRepresentation.base64EncodedString(),
                    "algorithm": "X25519-HKDF-SHA256-HMAC-SHA256"
                ])
            case "payment_mac_publish_key":
                publishEntered.continuation.yield(())
                for await _ in releasePublish.stream { break }
                return try packet(["operation": "payment_receipt", "control_id": reqID, "ok": true])
            case "payment_decide":
                let decision = try XCTUnwrap(obj["decision"] as? String)
                decisions.append(decision)
                if decision == "cancel", failCancelOnce {
                    failCancelOnce = false
                    throw AssistantPaymentChannelError.timeout
                }
                return try packet(["operation": "payment_receipt", "control_id": reqID, "ok": true, "confirmation_surface": "mac"])
            default:
                return try packet(["operation": "payment_receipt", "control_id": reqID, "ok": true])
            }
        }

        payment.receive(.attached(binding))
        for _ in 0..<200 where macGetCount == 0 || payment.busy { try await Task.sleep(for: .milliseconds(5)) }

        let firstPay = Task { await payment.decide(card, pay: true) }
        var authIter = authEntered.stream.makeAsyncIterator()
        _ = await authIter.next()
        XCTAssertTrue(payment.busy)

        await payment.decide(card, pay: false)
        XCTAssertEqual(decisions, ["cancel"])
        XCTAssertFalse(payment.submitted.contains(card.id), "Failed cancel cleared submitted, leaving only attemptGeneration to block stale pay")

        releaseAuth.continuation.yield(())
        await firstPay.value
        XCTAssertEqual(decisions, ["cancel"], "Resumed Touch ID must never sign or dispatch pay after cancel began")
        XCTAssertEqual(keyStorage.signCount, 0)

        // Race 2: Touch ID completes, then Cancel arrives while key registration (`payment_mac_publish_key`) is suspended.
        payment.authenticate = { _ in LAContext() }
        let secondPay = Task { await payment.decide(card, pay: true) }
        var pubIter = publishEntered.stream.makeAsyncIterator()
        _ = await pubIter.next()

        await payment.decide(card, pay: false)
        XCTAssertEqual(decisions, ["cancel", "cancel"])

        releasePublish.continuation.yield(())
        await secondPay.value
        XCTAssertEqual(decisions, ["cancel", "cancel"], "Resumed registration must never sign or dispatch pay after cancel")
        XCTAssertEqual(keyStorage.signCount, 0)
    }

}

private struct DeliveryNoContacts: AssistantContactsReading {
    func requestAccess() async throws { throw AssistantContactsFailure.permission }
    func snapshot() async throws -> AssistantContactsSnapshot { throw AssistantContactsFailure.permission }
}

private final class InMemoryPaymentKeyStorage: AssistantSecureEnclaveKeyStorage {
    private final class Key: AssistantSecureEnclaveKey {
        private let key = P256.Signing.PrivateKey()
        let onSign: () -> Void
        init(onSign: @escaping () -> Void) { self.onSign = onSign }
        func publicKey() throws -> Data { key.publicKey.x963Representation }
        func sign(_ bytes: Data) throws -> Data { onSign(); return try key.signature(for: bytes).derRepresentation }
    }
    private var stored: [AssistantPaymentKeys.Role: Key] = [:]
    private(set) var createdCount = 0
    private(set) var signCount = 0
    func existing(_ role: AssistantPaymentKeys.Role, context: LAContext?) throws -> (any AssistantSecureEnclaveKey)? { stored[role] }
    func create(_ role: AssistantPaymentKeys.Role, context: LAContext?) throws -> any AssistantSecureEnclaveKey {
        createdCount += 1
        let created = Key { [weak self] in self?.signCount += 1 }
        stored[role] = created
        return created
    }
}
