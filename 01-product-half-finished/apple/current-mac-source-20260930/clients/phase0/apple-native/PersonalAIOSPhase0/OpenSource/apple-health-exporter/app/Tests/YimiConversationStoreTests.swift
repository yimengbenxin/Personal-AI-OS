import Foundation
import XCTest
@testable import HealthKitExporter

final class YimiConversationStoreTests: XCTestCase {
    private func pairing(user: String = "owner-a", pairedAt: String = "2026-10-17T00:00:00Z") -> RealtimeDevicePairing {
        RealtimeDevicePairing(schema: RealtimeDevicePairing.schema,
            origin: RealtimeAPIOriginMigration.legacyOrigin, deviceID: "phone", userID: user, token: "token",
            governance: RealtimeWireGovernance(purposeScopes: [], consentRecordRefs: [], policyDecisionRefs: [],
                purposeTokenRefs: [], capabilityGrantRefs: []), media: ["data"], pairedAt: pairedAt)
    }

    private func temporaryFolder() throws -> URL {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        addTeardownBlock { try FileManager.default.removeItem(at: folder) }
        return folder
    }

    func testRepairingKeepsEachOwnersHistorySeparateAndLeavesLegacyUntouched() throws {
        let folder = try temporaryFolder()
        let legacy = folder.appendingPathComponent("yimi-conversation.json")
        let oldItems = [YimiItem(id: "old", kind: .me, text: "private old request", date: Date())]
        let legacyData = try JSONEncoder().encode(oldItems)
        try legacyData.write(to: legacy)
        let first = try XCTUnwrap(YimiConversationStore(folder: folder, pairing: pairing()))
        XCTAssertTrue(try first.load().isEmpty, "An ownerless legacy file cannot be attributed to this pairing")
        try first.write(oldItems)

        let second = try XCTUnwrap(YimiConversationStore(folder: folder, pairing: pairing(user: "owner-b")))
        XCTAssertTrue(try second.load().isEmpty, "A DEBUG replacement pairing starts without the previous owner's retained rows")
        let newItems = [YimiItem(id: "new", kind: .her, text: "new reply", date: Date())]
        try second.write(newItems)
        XCTAssertEqual(try first.load(), oldItems)
        XCTAssertEqual(try second.load(), newItems)
        XCTAssertEqual(try Data(contentsOf: legacy), legacyData)
        XCTAssertNil(YimiConversationStore(folder: folder, pairing: nil), "Unavailable pairing must not select a shared writable cache")
    }

    func testNewPairingGenerationIsolatedButEndpointMigrationKeepsHistory() throws {
        let folder = try temporaryFolder(), original = pairing()
        let store = try XCTUnwrap(YimiConversationStore(folder: folder, pairing: original))
        let items = [YimiItem(id: "retained", kind: .her, text: "saved reply", date: Date())]
        try store.write(items)
        let repaired = try XCTUnwrap(YimiConversationStore(folder: folder,
            pairing: pairing(pairedAt: "2026-10-18T00:00:00Z")))
        XCTAssertTrue(try repaired.load().isEmpty)
        let migrated = try RealtimeAPIOriginMigration.migrated(original)
        let migratedStore = try XCTUnwrap(YimiConversationStore(folder: folder, pairing: migrated))
        XCTAssertEqual(try migratedStore.load(), items, "Endpoint migration retains the authoritative pairing identity")
    }
    func testQueuedBubbleUsesReceiptAndRemainsReadableByRel26() throws {
        struct Rel26Row: Decodable {
            enum Delivery: String, Decodable { case sending, unconfirmed, failed }
            let id: String; let delivery: Delivery?
        }
        let folder = try temporaryFolder()
        let store = try XCTUnwrap(YimiConversationStore(folder: folder, pairing: pairing()))
        for via in ["text", "ptt"] {
            var item = YimiItem(id: "me-" + via, kind: .me, text: "下一句", date: Date(), delivery: .sending, via: via)
            item.setSubmissionDelivery(.queued)
            XCTAssertEqual(item.deliveryStatus, "排队中 · 她处理完上一句就发")
            XCTAssertFalse(item.offersTextResend)
            try store.write([item])
            XCTAssertTrue(try XCTUnwrap(store.load().first).isQueued)
            let legacy = try JSONDecoder().decode([Rel26Row].self, from: Data(contentsOf: store.url))
            XCTAssertEqual(legacy.first?.delivery, .sending)
            var shared = item; shared.seq = 12; shared.delivery = nil; shared.queued = nil
            var timeline = YimiConversationTimeline(items: [item, shared])
            item = try XCTUnwrap(timeline.items.first)
            XCTAssertTrue(item.isQueued, "shared timeline input proves storage, not foreground dispatch")
            item.setSubmissionDelivery(.accepted); timeline.upsert(item)
            XCTAssertNil(timeline.items.first?.deliveryStatus)
            item.setSubmissionDelivery(.rejected)
            XCTAssertEqual(item.deliveryStatus, "没发出去")
            XCTAssertTrue(item.offersTextResend, "expired admission can be retried after shared input was stored")
        }
    }

    func testRestoredAdmissionWaitsForItsOwnReplyWithoutOfferingResend() throws {
        var queued = YimiItem(id: "me-queued", kind: .me, text: "下一句", date: Date(), delivery: .sending)
        queued.setSubmissionDelivery(.queued, processedID: "d-queued")
        var timeline = YimiConversationTimeline(items: [queued])
        timeline.settleTypedSends(AssistantCentralTextConsumer())
        let waiting = try XCTUnwrap(timeline.items.first)
        XCTAssertEqual(waiting.deliveryStatus, "已接收 · 等待同步处理状态")
        XCTAssertFalse(waiting.offersTextResend)
        timeline.upsert(YimiItem(id: "her-other", kind: .her, text: "另一句", date: Date()))
        XCTAssertNotNil(timeline.items.first?.deliveryStatus)
        timeline.upsert(YimiItem(id: "her-d-queued", kind: .her, text: "这句的回复", date: Date()))
        XCTAssertNil(timeline.items.first?.deliveryStatus)
    }

}


extension YimiConversationStoreTests {
    @MainActor func testExt13RenderedDrainKeepsRepliesQueuedWhileAwaitingACK() async throws {
        let fixture = try CentralTextTestFixture(); var consumer = try fixture.consumer()
        for chunk in try fixture.chunks() { try consumer.accept(chunk) }
        let presentation = try XCTUnwrap(consumer.presentation)
        let queue = YimiRenderedACKQueue()
        queue.enqueue(presentation, id: "a")
        var sent: [String] = []
        await queue.drain(visible: true, save: { true }, send: { _ in
            sent.append("a")
            await Task.yield()
            queue.enqueue(presentation, id: "b")
        })
        XCTAssertNotNil(queue.pending["b"], "The ACK for a must not erase b")
        await queue.drain(visible: true, save: { true }, send: { _ in sent.append("b") })
        XCTAssertEqual(sent, ["a", "b"])
        XCTAssertTrue(queue.pending.isEmpty)
    }
}


extension YimiConversationStoreTests {
    @MainActor func testExt13RenderedDrainOnlyACKsItsDurableSnapshot() async throws {
        let fixture = try CentralTextTestFixture(); var consumer = try fixture.consumer()
        for chunk in try fixture.chunks() { try consumer.accept(chunk) }
        let presentation = try XCTUnwrap(consumer.presentation), queue = YimiRenderedACKQueue()
        queue.enqueue(presentation, id: "a")
        var sends = 0
        await queue.drain(visible: true, save: {
            queue.enqueue(presentation, id: "b")
            return true
        }, send: { _ in sends += 1 })
        XCTAssertEqual(sends, 1)
        XCTAssertNotNil(queue.pending["b"])
        await queue.drain(visible: false, save: { XCTFail("Hidden chat must not drain"); return true }, send: { _ in XCTFail("Hidden chat must not ACK") })
        await queue.drain(visible: true, save: { false }, send: { _ in XCTFail("Unsaved chat must not ACK") })
        XCTAssertNotNil(queue.pending["b"])
        await queue.drain(visible: true, save: { true }, send: { _ in sends += 1 })
        XCTAssertEqual(sends, 2)
        queue.enqueue(presentation, id: "b")
        XCTAssertTrue(queue.pending.isEmpty, "Same reply version is ACKed once")
    }
}

extension YimiConversationStoreTests {
    private func callWire(_ role: String, seq: Int, callID: String = "placed") throws -> CentralTimelineItem {
        let json: [String: Any] = ["seq": seq, "item_id": "server-\(seq)", "kind": role == "user" ? "owner" : "yimi",
            "via": "call", "text": "server \(role)", "at": "2026-10-28T12:00:00Z", "source_class": "iphone",
            "call": ["id": callID, "turn": 0, "role": role]]
        return try JSONDecoder().decode(CentralTimelineItem.self, from: JSONSerialization.data(withJSONObject: json))
    }

    func testCallAuthorityReplacesLiveLinesInEitherArrivalOrderAndIncrementalMerge() throws {
        let roles = ["user", "assistant", "main_agent"]
        let call = CentralCall(id: "placed", state: "live", lines: roles.map {
            .init(callID: "placed", turn: 0, role: $0, text: "live \($0)", interrupted: false)
        })
        for serverFirst in [false, true] {
            var source = YimiConversationTimeline(), display = YimiConversationTimeline()
            if !serverFirst { source.accept(call, ownerIdentity: "owner") }
            display.merge(source, ownerIdentity: "owner")
            for (offset, role) in roles.enumerated() {
                source.accept(try callWire(role, seq: offset + 1), ownerIdentity: "owner")
                display.merge(source, ownerIdentity: "owner")
                XCTAssertNil(display.item(id: "call-placed/0-\(role)"), "Removal and insertion must share one source revision")
            }
            source.accept(call, ownerIdentity: "owner")
            display.merge(source, ownerIdentity: "owner")
            XCTAssertEqual(source.items.count, 4)
            XCTAssertEqual(display.items.count, 4)
            XCTAssertNotNil(source.item(id: "call-placed"), "Live state and its original clock anchor stay local")
            for role in roles {
                XCTAssertEqual(source.items.filter { $0.callID == "placed" && $0.turn == 0 && $0.role == role }.count, 1)
            }
            let restored = YimiConversationTimeline(items: try JSONDecoder().decode([YimiItem].self,
                from: JSONEncoder().encode(source.items)))
            XCTAssertEqual(restored.items, source.items)
        }
    }

    func testCallEndMetadataDoesNotReplaceWatchLatestAndOldCacheStillDecodes() throws {
        var timeline = YimiConversationTimeline()
        timeline.accept(try callWire("assistant", seq: 1), ownerIdentity: "owner")
        let endJSON = #"{"seq":2,"item_id":"server-end","kind":"notice","via":"call","text":"通话结束","at":"2026-10-28T12:01:00Z","source_class":"iphone","call":{"id":"placed","duration_ms":60000}}"#
        timeline.accept(try JSONDecoder().decode(CentralTimelineItem.self, from: Data(endJSON.utf8)), ownerIdentity: "owner")
        XCTAssertEqual(timeline.latestAssistantItem(ownerIdentity: "owner")?.id, "server-1")
        XCTAssertEqual(timeline.callLines("placed").map(\.id), ["server-1"], "Call-end metadata is never a live caption")
        let row = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(timeline.item(id: "server-end"))) as? [String: Any])
        XCTAssertEqual(row["callDuration"] as? Int, 60000)
        XCTAssertEqual(row["sourceClass"] as? String, "iphone")
        let scope = WatchBindingScope(watch_device_id: "00000000-0000-4000-8000-000000000001", pair_version: "1")
        let relay = WatchRelaySources(ownerIdentity: "owner", ownerPairingIdentity: "pair", items: timeline.items,
            question: nil, errands: [], care: nil, payments: [], serverReachable: true)
        let latest = relay.state(revision: 1, scope: scope, currentOwner: { _, _ in true }).latest
        XCTAssertEqual(latest?.card_id, "server-1")
        XCTAssertEqual(latest?.kind, .call)
        let oldJSON = #"{"id":"old","kind":"her","text":"saved","lines":[],"date":0}"#
        let old = try JSONDecoder().decode(YimiItem.self, from: Data(oldJSON.utf8))
        XCTAssertEqual(old.id, "old")
    }

    func testServerCallClassificationUsesWireIntentAndExactIdentity() throws {
        var timeline = YimiConversationTimeline()
        timeline.accept(try callWire("assistant", seq: 1, callID: "ambient-placed"), ownerIdentity: "owner")
        let restored = YimiConversationTimeline(items: timeline.items)
        XCTAssertEqual(restored.items.first?.recordKind, .call, "Server intent wins over a legacy-looking call ID")
        XCTAssertEqual(restored.chatItems.count, 1)
        let other = CentralCall(id: "other", state: "live", lines: [
            .init(callID: "other", turn: 0, role: "assistant", text: "other call", interrupted: false)])
        timeline.accept(other)
        XCTAssertNotNil(timeline.item(id: "call-other/0-assistant"))
    }
}


extension YimiConversationStoreTests {
    func testServerCallSequenceKeepsInterleavedTypedMessageBetweenSections() throws {
        var timeline = YimiConversationTimeline()
        timeline.upsert(YimiItem(id: "server-3", kind: .her, text: "main", date: Date(timeIntervalSince1970: 1793188800), via: "call", callID: "placed", turn: 0, role: "main_agent", seq: 3))
        timeline.upsert(YimiItem(id: "typed", kind: .me, text: "typed", date: Date(timeIntervalSince1970: 1793188800), via: "text", seq: 2))
        timeline.upsert(YimiItem(id: "server-1", kind: .her, text: "front", date: Date(timeIntervalSince1970: 1793188800), via: "call", callID: "placed", turn: 0, role: "assistant", seq: 1))
        XCTAssertEqual(timeline.items.map(\.id), ["server-1", "typed", "server-3"])
    }
}

extension YimiConversationStoreTests {
    func testSourceNotesUseTheApprovedLabelsAndOnlyForeignDeviceNames() {
        func note(_ via: String, _ kind: YimiItem.Kind = .me, _ device: String = "iphone", local: String = "iphone") -> String? {
            YimiItem(id: "source", kind: kind, text: "fixture", date: Date(), via: via, sourceClass: device).sourceNote(localDevice: local)?.text
        }
        XCTAssertNil(note("text"))
        XCTAssertEqual(note("text", .me, "mac"), "Mac")
        XCTAssertEqual(note("text", .me, "iphone", local: "mac"), "iPhone")
        XCTAssertEqual(note("ptt"), "按住说话")
        XCTAssertEqual(note("ptt", .me, "watch"), "按住说话 · 手表")
        XCTAssertEqual(note("ambient", .me, "glasses"), "随身模式 · 眼镜")
        XCTAssertNil(note("ambient", .her, "glasses"), "Her ordinary reply does not repeat the owner's source")
        XCTAssertEqual(note("proactive", .her), "她主动说")
        XCTAssertEqual(note("errand", .her), "办事结果")
        XCTAssertEqual(note("queue", .her), "排队的事")
        XCTAssertEqual(note("queue", .me, "mac"), "排队的事 · Mac")
        XCTAssertNil(note("call"))
    }

}

extension YimiConversationStoreTests {
    private func sectionLine(_ id: String, turn: Int, role: String, callID: String = "call-a") -> YimiItem {
        YimiItem(id: id, kind: role == "user" ? .me : .her, text: "fixture \(id)",
            date: Date(timeIntervalSince1970: 1_000 + Double(turn)), via: "call", callID: callID,
            turn: turn, role: role, sourceClass: "glasses")
    }

    func testCallSectionsSplitAtTypedMessagesAndAttachOnlyTheirOwnEnd() throws {
        let start = YimiItem(id: "call-call-a", kind: .call, text: "", date: Date(timeIntervalSince1970: 999), via: "call", callID: "call-a")
        let typed = YimiItem(id: "typed", kind: .me, text: "typed", date: Date(timeIntervalSince1970: 1001), via: "text")
        let end = YimiItem(id: "end", kind: .her, text: "通话结束", date: Date(timeIntervalSince1970: 1251),
            via: "call", callID: "call-a", callDuration: 252000)
        let rows = YimiChatRow.build([start, sectionLine("front", turn: 0, role: "assistant"),
            sectionLine("user", turn: 0, role: "user"), typed,
            sectionLine("main", turn: 1, role: "main_agent"), end])
        XCTAssertEqual(rows.count, 3)
        guard case .call(let first) = rows[0], case .message = rows[1], case .call(let second) = rows[2] else { return XCTFail("Typed text stays a bubble between two call sections") }
        XCTAssertEqual(first.id, "call-call-a")
        XCTAssertEqual(first.lines.map(\.id), ["user", "front"])
        XCTAssertTrue(first.continues); XCTAssertNil(first.end)
        XCTAssertTrue(second.resumed); XCTAssertEqual(second.end, end)
        XCTAssertEqual(second.deviceName(localDevice: "iphone"), "眼镜")
        XCTAssertEqual(YimiCallSection.durationLabel(252000), "4 分 12 秒")
        XCTAssertTrue(second.accessibilityLabel(localDevice: "iphone", live: false).contains("通话继续，眼镜"))
        XCTAssertTrue(second.accessibilityLabel(localDevice: "iphone", live: false).contains("4 分 12 秒，1句"))
        let footer = YimiChatRow.build([typed, end])
        guard case .call(let onlyEnd) = footer.last else { return XCTFail("A close after text is a footer-only row") }
        XCTAssertTrue(onlyEnd.isFooterOnly)
        XCTAssertEqual(onlyEnd.end, end)
    }

    func testSharedCallMediaSurvivesCacheAndLabelsItsTimelineSection() throws {
        for (media, title) in [("voice", "语音通话"), ("video", "视频通话")] {
            let data = Data("""
                {"seq":1,"item_id":"line","kind":"owner","via":"call","text":"hello",
                 "at":"2026-11-02T00:00:00Z","call":{"id":"call","turn":0,"role":"user","media":"\(media)"}}
                """.utf8)
            let wire = try JSONDecoder().decode(CentralTimelineItem.self, from: data)
            var timeline = YimiConversationTimeline(items: [])
            timeline.accept(wire)
            let restored = try JSONDecoder().decode([YimiItem].self, from: JSONEncoder().encode(timeline.items))
            guard case .call(let section) = YimiChatRow.build(restored).first else { return XCTFail("missing call") }
            XCTAssertEqual(section.title(live: false), title)
            XCTAssertTrue(section.accessibilityLabel(localDevice: "iphone", live: false).contains(title))
        }
        let historical = YimiChatRow.build([sectionLine("legacy", turn: 0, role: "user")])
        guard case .call(let section) = historical.first else { return XCTFail("missing historical call") }
        XCTAssertEqual(section.title(live: false), "通话")
    }

    func testLongCallFoldsOnlyAboveEightLinesAndKeepsOpeningAndLatest() throws {
        let lines = (0..<12).map { sectionLine("line-\($0)", turn: $0 / 3, role: ["user", "assistant", "main_agent"][$0 % 3]) }
        guard case .call(let section) = YimiChatRow.build(lines).first else { return XCTFail("Expected call section") }
        XCTAssertEqual(section.foldedCount, 6)
        XCTAssertEqual(section.displayedLines(expanded: false).map(\.id), ["line-0", "line-1", "line-8", "line-9", "line-10", "line-11"])
        XCTAssertEqual(section.displayedLines(expanded: true), lines)
        guard case .call(let eight) = YimiChatRow.build(Array(lines.prefix(8))).first else { return XCTFail("Expected eight-line section") }
        XCTAssertEqual(eight.foldedCount, 0)
        XCTAssertEqual(eight.displayedLines(expanded: false).count, 8)
        guard case .call(let nine) = YimiChatRow.build(Array(lines.prefix(9))).first else { return XCTFail("Expected nine-line section") }
        XCTAssertEqual(nine.foldedCount, 3)
        let ordinary = YimiItem(id: "call-looking", kind: .me, text: "typed", date: Date(), via: "text")
        guard case .message = YimiChatRow.build([ordinary]).first else { return XCTFail("IDs do not classify calls") }
    }
}


extension YimiConversationStoreTests {
    func testRetiringLocalCallRecordKeepsServerRetainedTurns() {
        var timeline = YimiConversationTimeline()
        let date = Date(timeIntervalSince1970: 1000)
        timeline.upsert(YimiItem(id: "call-old", kind: .call, text: "", date: date, via: "call", callID: "old"))
        timeline.upsert(YimiItem(id: "retained-turn", kind: .her, text: "reply", date: date, via: "call", callID: "old", turn: 0, role: "assistant", seq: 1))
        for index in 0..<600 {
            timeline.upsert(YimiItem(id: "call-local-\(index)", kind: .call, text: "", date: date.addingTimeInterval(Double(index + 1)),
                via: "call", callID: "local-\(index)"))
        }
        XCTAssertNil(timeline.item(id: "call-old"))
        XCTAssertNotNil(timeline.item(id: "retained-turn"), "Local record budget cannot retire shared server history")
    }
}


extension YimiConversationStoreTests {
    func testLateLiveMetadataDoesNotAddAnotherCallSectionAfterTypedText() throws {
        let line = sectionLine("server-first", turn: 0, role: "assistant")
        let typed = YimiItem(id: "typed", kind: .me, text: "typed", date: line.date.addingTimeInterval(1), via: "text")
        let record = YimiItem(id: "call-call-a", kind: .call, text: "", date: line.date.addingTimeInterval(2), via: "call", callID: "call-a")
        let rows = YimiChatRow.build([line, typed, record])
        XCTAssertEqual(rows.count, 2)
        guard case .call(let section) = rows[0] else { return XCTFail("Expected first call section") }
        XCTAssertEqual(section.record, record)
        XCTAssertEqual(section.date, line.date)
    }
}


extension YimiConversationStoreTests {
    func testLateLocalCallLineDoesNotMoveAcrossTypedText() {
        var timeline = YimiConversationTimeline()
        timeline.upsert(sectionLine("front", turn: 1, role: "assistant"))
        timeline.upsert(YimiItem(id: "typed", kind: .me, text: "typed", date: Date(), via: "text"))
        timeline.upsert(sectionLine("main-later", turn: 0, role: "main_agent"))
        XCTAssertEqual(timeline.items.map(\.id), ["front", "typed", "main-later"])
        XCTAssertEqual(YimiChatRow.build(timeline.chatItems).count, 3)
    }

    func testCallEndWithoutDurationAndMissingTurnRoleStaySafeAcrossConsumers() throws {
        let base = Date(timeIntervalSince1970: 2_000)
        let owner = "owner-1"
        let reply = YimiItem(id: "her-1", kind: .her, text: "真实回复", date: base, via: "call",
            callID: "call-legacy", turn: 1, role: "assistant", ownerIdentity: owner)
        // Mirrors a legacy-cached call-end item whose optional callDuration was stripped on round-trip.
        let legacyEnd = YimiItem(id: "call-end:legacy-hash", kind: .her, text: "通话结束",
            date: base.addingTimeInterval(30), via: "call", callID: "call-legacy",
            turn: nil, role: nil, ownerIdentity: owner, callDuration: nil)
        let missingFields = YimiItem(id: "call-line-nil", kind: .her, text: "缺字段字幕",
            date: base.addingTimeInterval(5), via: "call", callID: "call-missing",
            turn: nil, role: nil, ownerIdentity: owner)
        let unknownRole = YimiItem(id: "call-line-other", kind: .her, text: "未知角色字幕",
            date: base.addingTimeInterval(6), via: "call", callID: "call-missing",
            turn: 0, role: "system", ownerIdentity: owner)
        let dupA = YimiItem(id: "call-dup-a", kind: .call, text: "", date: base, via: "call", callID: "call-dup")
        let dupB = YimiItem(id: "call-dup-b", kind: .call, text: "", date: base.addingTimeInterval(1), via: "call", callID: "call-dup")

        XCTAssertTrue(legacyEnd.isCallEndMarker)
        XCTAssertFalse(reply.isCallEndMarker)
        XCTAssertFalse(YimiItem(id: "call-end:plain", kind: .her, text: "普通消息", date: base, via: "text").isCallEndMarker)

        var timeline = YimiConversationTimeline()
        timeline.upsert(reply)
        timeline.upsert(legacyEnd)
        XCTAssertEqual(timeline.callLines("call-legacy").map(\.id), ["her-1"])
        XCTAssertEqual(timeline.latestAssistantItem(ownerIdentity: owner)?.id, "her-1")

        let scope = WatchBindingScope(watch_device_id: "00000000-0000-4000-8000-000000000001", pair_version: "1")
        let relayState = WatchRelaySources(ownerIdentity: owner, ownerPairingIdentity: owner,
            items: timeline.items, question: nil, errands: [], care: nil, payments: [], serverReachable: true)
            .state(revision: 1, scope: scope, currentOwner: { principal, _ in principal == owner })
        XCTAssertEqual(relayState.latest?.card_id, "her-1")

        let rows = YimiChatRow.build([reply, legacyEnd, missingFields, unknownRole, dupA, dupB])
        guard case .call(let legacySection) = rows[0] else { return XCTFail("Expected legacy call section") }
        XCTAssertEqual(legacySection.lines.map(\.id), ["her-1"])
        XCTAssertEqual(legacySection.end?.id, "call-end:legacy-hash")
        XCTAssertTrue(legacySection.accessibilityLabel(localDevice: "mac", live: false).contains("1句"))

        guard case .call(let missingSection) = rows[1] else { return XCTFail("Expected missing-field call section") }
        XCTAssertEqual(missingSection.lines.map(\.id), ["call-line-other", "call-line-nil"])
        guard case .call(let dupSection) = rows[2] else { return XCTFail("Expected duplicate-callID section") }
        XCTAssertEqual(dupSection.callID, "call-dup")
    }
}
