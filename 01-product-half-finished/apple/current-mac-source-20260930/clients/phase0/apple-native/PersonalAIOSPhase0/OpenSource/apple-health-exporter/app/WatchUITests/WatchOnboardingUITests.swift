import XCTest

final class WatchOnboardingUITests: XCTestCase {
    @MainActor
    func testContinueOpensPermissionExplanation() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["-yimi.watch.onboardingCompleted", "NO"]
        app.launch()
        XCTAssertTrue(app.staticTexts["依米也在手表上了"].waitForExistence(timeout: 10))
        let next = app.buttons["继续"]
        XCTAssertTrue(next.waitForExistence(timeout: 5))
        if !next.isHittable { app.swipeUp() }
        XCTAssertTrue(next.isHittable)
        next.tap()
        XCTAssertTrue(app.staticTexts["依米会用到"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["麦克风"].exists)
        let screenshot = XCTAttachment(screenshot: app.screenshot())
        screenshot.name = "Watch permission explanation after Continue tap"
        screenshot.lifetime = .keepAlways
        add(screenshot)
    }
}
