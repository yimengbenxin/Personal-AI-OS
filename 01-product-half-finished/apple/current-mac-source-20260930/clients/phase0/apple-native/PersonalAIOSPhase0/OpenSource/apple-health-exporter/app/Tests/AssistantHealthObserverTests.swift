import XCTest
import HealthKit
@testable import HealthKitExporter

final class AssistantHealthObserverTests: XCTestCase {
    func testStopDuringRegistrationPreventsLateQueries() async {
        let gate = ObserverDeliveryGate(), handles = ObserverHandles()
        let observers = makeObservers(gate, handles)
        let registration = observers.beginRegistration()
        let start = Task { await observers.start(registration: registration) { _ in } }
        await fulfillment(of: [gate.entered], timeout: 3)
        observers.stop(registration: registration)
        await gate.resume()
        await start.value
        XCTAssertEqual(handles.executedCount, 1, "A revoked registration must not execute the remaining metrics")
        XCTAssertEqual(handles.activeCount, 0, "Late delivery completion must not revive stopped observers")
    }

    func testReplacementSurvivesOldCompletionAndExactCancellation() async {
        let gate = ObserverDeliveryGate(), handles = ObserverHandles()
        let observers = makeObservers(gate, handles)
        let old = observers.beginRegistration()
        let start = Task { await observers.start(registration: old) { _ in } }
        await fulfillment(of: [gate.entered], timeout: 3)
        let replacement = observers.beginRegistration()
        await observers.start(registration: replacement) { _ in }
        XCTAssertEqual(handles.activeCount, 2)
        await gate.resume()
        await start.value
        observers.stop(registration: old)
        XCTAssertEqual(handles.executedCount, 3, "A superseded registration must not append another metric")
        XCTAssertEqual(handles.activeCount, 2, "Old coordinator completion must only cancel its own registration")
        observers.stop(registration: replacement)
        XCTAssertEqual(handles.activeCount, 0)
    }

    func testRetiredRegistrationCannotStartAfterReplacement() async {
        let handles = ObserverHandles()
        let observers = AssistantHealthObservers(metrics: [.heartRate, .stepCount],
            execute: { handles.execute($0) }, stop: { handles.stop($0) }, enableDelivery: { _, _ in })
        let old = observers.beginRegistration()
        let replacement = observers.beginRegistration()
        await observers.start(registration: replacement) { _ in }
        await observers.start(registration: old) { _ in }
        observers.stop(registration: old)
        XCTAssertEqual(handles.executedCount, 2)
        XCTAssertEqual(handles.activeCount, 2)
        observers.stop(registration: replacement)
    }

    private func makeObservers(_ gate: ObserverDeliveryGate, _ handles: ObserverHandles) -> AssistantHealthObservers {
        AssistantHealthObservers(metrics: [.heartRate, .stepCount], execute: { handles.execute($0) },
            stop: { handles.stop($0) }, enableDelivery: { _, _ in await gate.pauseFirst() })
    }
}

actor ObserverDeliveryGate {
    nonisolated let entered = XCTestExpectation(description: "first background delivery is suspended")
    private var first = true
    private var continuation: CheckedContinuation<Void, Never>?
    func pauseFirst() async {
        guard first else { return }
        first = false
        await withCheckedContinuation { continuation in
            self.continuation = continuation
            entered.fulfill()
        }
    }
    func resume() { continuation?.resume(); continuation = nil }
}

final class ObserverHandles: @unchecked Sendable {
    private let lock = NSLock()
    private var active: Set<ObjectIdentifier> = []
    private var executed = 0
    var activeCount: Int { lock.withLock { active.count } }
    var executedCount: Int { lock.withLock { executed } }
    func execute(_ query: HKObserverQuery) { lock.withLock { executed += 1; active.insert(ObjectIdentifier(query)) } }
    func stop(_ query: HKObserverQuery) { _ = lock.withLock { active.remove(ObjectIdentifier(query)) } }
}
