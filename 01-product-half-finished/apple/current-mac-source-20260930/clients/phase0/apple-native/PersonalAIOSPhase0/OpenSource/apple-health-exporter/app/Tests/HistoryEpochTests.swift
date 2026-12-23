import Foundation
import GRDB
import XCTest
@testable import HealthKitExporter

final class HistoryEpochTests: XCTestCase {
    func testV5IndexIsEmptiedWithoutMigratingOrRepeatingOnReconnect() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let url = root.appendingPathComponent("assistant-local-operations.sqlite")
        let db = try AssistantLocalOperationDatabase(url: url)
        let inspection = try DatabaseQueue(path: url.path)
        func migrations() throws -> [String] {
            try inspection.read { try String.fetchAll($0, sql: "SELECT identifier FROM grdb_migrations ORDER BY rowid") }
        }
        let before = try migrations()
        _ = try db.enqueue(operationID: "old", kind: "start", fingerprint: String(repeating: "a", count: 64), createdAt: Date())
        let epoch = String(repeating: "a", count: 32)
        try db.discardProductHistory(epoch: epoch)
        XCTAssertTrue(try db.pending().isEmpty)
        XCTAssertEqual(try migrations(), before)
        _ = try db.enqueue(operationID: "new", kind: "start", fingerprint: String(repeating: "b", count: 64), createdAt: Date())
        try db.discardProductHistory(epoch: epoch)
        XCTAssertNotNil(try db.operation(operationID: "new"))
    }

    func testEpochRetiresLocalRowsAndSurvivesCacheRestore() throws {
        var state = CentralTerminalState()
        state.bindOwner("synthetic-owner")
        state.timeline.upsert(YimiItem(id: "old", kind: .her, text: "synthetic history", date: Date()))
        state.lastSeq = 50
        XCTAssertTrue(state.applyHistoryEpoch(String(repeating: "a", count: 32)))
        XCTAssertTrue(state.timeline.items.isEmpty)
        XCTAssertEqual(state.lastSeq, 0)
        XCTAssertEqual(state.ownerIdentity, "synthetic-owner")
        var restored = CentralTerminalState()
        try restored.restore(state.encodedCache())
        XCTAssertFalse(restored.applyHistoryEpoch(String(repeating: "a", count: 32)))
        XCTAssertTrue(restored.historyEpochConfirmed)
        XCTAssertTrue(restored.applyHistoryEpoch(String(repeating: "b", count: 32)), "rollback uses another generation")
    }

    func testConversationStorePurgesCorruptCopiesBeforeCommittingEpoch() throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let pairing = RealtimeDevicePairing(schema: RealtimeDevicePairing.schema,
            origin: RealtimeAPIOriginMigration.legacyOrigin, deviceID: "phone", userID: "synthetic-owner", token: "synthetic-token",
            governance: RealtimeWireGovernance(purposeScopes: [], consentRecordRefs: [], policyDecisionRefs: [],
                purposeTokenRefs: [], capabilityGrantRefs: []), media: ["data"], pairedAt: "2026-10-25T00:00:00Z")
        let store = try XCTUnwrap(YimiConversationStore(folder: folder, pairing: pairing))
        try store.write([YimiItem(id: "old", kind: .her, text: "synthetic history", date: Date())])
        let corrupt = store.url.deletingPathExtension().appendingPathExtension("corrupt-1.json")
        try Data("synthetic history".utf8).write(to: corrupt)
        let legacy = folder.appendingPathComponent("yimi-conversation.json")
        let guest = folder.appendingPathComponent("yimi-conversation-guest.json")
        try Data("synthetic old owner".utf8).write(to: legacy)
        try Data("synthetic guest".utf8).write(to: guest)
        let fixture = folder.appendingPathComponent("acceptance-fixture.json")
        try Data("protected fixture".utf8).write(to: fixture)
        let epoch = String(repeating: "a", count: 32)
        try store.retireHistory(for: epoch)
        XCTAssertTrue(try store.load().isEmpty)
        XCTAssertFalse(FileManager.default.fileExists(atPath: corrupt.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: legacy.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: guest.path))
        XCTAssertEqual(store.historyEpoch(), epoch)
        XCTAssertEqual(try Data(contentsOf: fixture), Data("protected fixture".utf8))
        try store.write([YimiItem(id: "new", kind: .her, text: "new synthetic history", date: Date())], historyEpoch: epoch)
        try store.retireHistory(for: epoch)
        XCTAssertEqual(try store.load().count, 1)
        let newer = String(repeating: "b", count: 32)
        try store.retireHistory(for: newer, generation: AssistantHistoryFiles.nextGeneration())
        XCTAssertThrowsError(try store.retireHistory(for: epoch, generation: 0), "a delayed older writer cannot reset the epoch backwards")
        XCTAssertThrowsError(try store.write([], historyEpoch: epoch))
        XCTAssertEqual(store.historyEpoch(), newer)
    }

    func testInitialSeedReturnsFalseAndConcurrentReaderDoesNotFailHistoryDiscard() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let url = root.appendingPathComponent("assistant-local-operations.sqlite")
        let db = try AssistantLocalOperationDatabase(url: url)
        let epoch1 = String(repeating: "1", count: 32)
        let epoch2 = String(repeating: "2", count: 32)
        // Fresh empty database seeds .history-epoch without reporting a discard.
        XCTAssertFalse(try db.discardProductHistory(epoch: epoch1))
        XCTAssertFalse(try db.discardProductHistory(epoch: epoch1))

        _ = try db.enqueue(operationID: "op-1", kind: "start", fingerprint: String(repeating: "a", count: 64), createdAt: Date())
        // Enable WAL mode and hold an active concurrent read transaction on a second connection so WAL checkpoint reports busy != 0.
        let reader = try DatabaseQueue(path: url.path)
        try reader.writeWithoutTransaction { conn in
            try conn.execute(sql: "PRAGMA journal_mode = WAL")
        }
        let locked = DispatchSemaphore(value: 0)
        let release = DispatchSemaphore(value: 0)
        let readQueue = DispatchQueue(label: "history-epoch-reader")
        readQueue.async {
            try? reader.inTransaction(.deferred) { conn in
                _ = try Int.fetchOne(conn, sql: "SELECT COUNT(*) FROM local_operations")
                locked.signal()
                release.wait()
                return .commit
            }
        }
        locked.wait()
        defer { release.signal() }
        XCTAssertTrue(try db.discardProductHistory(epoch: epoch2))
        XCTAssertTrue(try db.pending().isEmpty)
        XCTAssertFalse(try db.discardProductHistory(epoch: epoch2))
    }

    func testInitialEpochSeedingPreservesPreReadyMoveAndCareWorkWhileCleaningLegacyV5Rows() throws {
        // 1. Fresh DB without .history-epoch: pre-ready Watch workout + careSafe survive initial epoch seed.
        let freshRoot = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: freshRoot) }
        let freshDB = try AssistantLocalOperationDatabase(url: freshRoot.appendingPathComponent("fresh.sqlite"))
        let rideEvent = try MoveLifecycleRecord(
            event: .rideState(RideState(ride_id: UUID().uuidString.lowercased(), state: "started", at: Date(), started_by: "watch")),
            identity: "owner", sourceSession: nil
        )
        let checkpoint = Data("fresh-ride-checkpoint".utf8)
        try freshDB.preserveMoveEvents([rideEvent], checkpoint: checkpoint)
        let care = try freshDB.preserveCareSafe(identity: "owner", deviceID: "phone")
        let epoch1 = String(repeating: "1", count: 32)
        let epoch2 = String(repeating: "2", count: 32)

        let freshResult = try freshDB.reconcileProductHistory(epoch: epoch1)
        XCTAssertFalse(freshResult.didDiscard)
        XCTAssertEqual(try freshDB.pendingMoveEvents(identity: "owner").map(\.id), [rideEvent.id])
        XCTAssertEqual(try freshDB.moveCheckpoint(identity: "owner"), checkpoint)
        XCTAssertEqual(try freshDB.pendingCareSafe(identity: "owner")?.controlID, care.controlID)

        // 2. Upgraded v5 DB (pre-existing rows at DB open, no .history-epoch) + new pre-ready work:
        //    pre-existing legacy rows are deleted while newly admitted launch work survives.
        let legacyRoot = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: legacyRoot) }
        let legacyURL = legacyRoot.appendingPathComponent("legacy.sqlite")
        do {
            let v5 = try AssistantLocalOperationDatabase(url: legacyURL)
            _ = try v5.enqueue(operationID: "v5-legacy-op", kind: "start", fingerprint: String(repeating: "a", count: 64), createdAt: Date())
            let oldMove = try MoveLifecycleRecord(
                event: .navState(NavState(nav_id: UUID().uuidString.lowercased(), state: "cancelled", at: Date())),
                identity: "owner", sourceSession: nil
            )
            try v5.preserveMoveEvents([oldMove], checkpoint: Data("v5-checkpoint".utf8))
        }
        let reopened = try AssistantLocalOperationDatabase(url: legacyURL)
        let newRide = try MoveLifecycleRecord(
            event: .rideState(RideState(ride_id: UUID().uuidString.lowercased(), state: "started", at: Date(), started_by: "watch")),
            identity: "owner", sourceSession: nil
        )
        let newCheckpoint = Data("new-launch-checkpoint".utf8)
        try reopened.preserveMoveEvents([newRide], checkpoint: newCheckpoint)
        let newCare = try reopened.preserveCareSafe(identity: "owner", deviceID: "phone")

        let upgradeResult = try reopened.reconcileProductHistory(epoch: epoch1)
        XCTAssertTrue(upgradeResult.didDiscard)
        XCTAssertNil(try reopened.operation(operationID: "v5-legacy-op"))
        XCTAssertEqual(try reopened.pendingMoveEvents(identity: "owner").map(\.id), [newRide.id])
        XCTAssertEqual(try reopened.moveCheckpoint(identity: "owner"), newCheckpoint)
        XCTAssertEqual(try reopened.pendingCareSafe(identity: "owner")?.controlID, newCare.controlID)
        XCTAssertTrue(upgradeResult.preservedOperationIDs.contains(newCare.controlID))
        XCTAssertTrue(upgradeResult.preservedMoveEventIDs.contains(newRide.id))
        XCTAssertTrue(upgradeResult.preservedMoveCheckpointIdentities.contains("owner"))

        // 3. Subsequent genuine epoch change wipes everything including the previously preserved records.
        let resetResult = try reopened.reconcileProductHistory(epoch: epoch2)
        XCTAssertTrue(resetResult.didDiscard)
        XCTAssertTrue(try reopened.pendingMoveEvents(identity: "owner").isEmpty)
        XCTAssertNil(try reopened.moveCheckpoint(identity: "owner"))
        XCTAssertNil(try reopened.pendingCareSafe(identity: "owner"))
    }
}
