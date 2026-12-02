import XCTest

/// Lead-only acceptance on an already paired iPhone; no simulated biometrics or provider secrets.
final class YimiModelSettingsUITests: XCTestCase {
    private var app: XCUIApplication!
    private var environment: [String: String] { ProcessInfo.processInfo.environment }
    override func setUpWithError() throws {
        try XCTSkipUnless(environment["YIMI_MODEL_SETTINGS_REAL_CLICK"] == "1", "Lead runs after owner device approval")
        continueAfterFailure = false
        app = XCUIApplication(); app.launch()
        let settings = app.buttons["她了解你"].firstMatch
        XCTAssertTrue(settings.waitForExistence(timeout: 30)); settings.tap()
        let entry = app.descendants(matching: .any)["modelSettings.entry"].firstMatch
        XCTAssertTrue(entry.waitForExistence(timeout: 10)); entry.tap()
        XCTAssertTrue(app.navigationBars["模型与密钥"].waitForExistence(timeout: 10))
    }

    func testHomeShowsFiveSectionsWithoutTechnicalDetails() {
        for title in ["主脑", "通话", "子代理", "服务商", "用量"] {
            let label = app.staticTexts[title].firstMatch
            if !label.isHittable { app.swipeUp() }
            XCTAssertTrue(label.waitForExistence(timeout: 10))
        }
        XCTAssertFalse(app.staticTexts["已保存版本"].exists)
        shot("settings-loaded")
    }

    func testThreePickersReachReviewWithoutSaving() throws {
        try XCTSkipUnless(environment["YIMI_MODEL_SETTINGS_PICKERS"] == "1", "Lead runs picker acceptance only")
        let textProvider = try XCTUnwrap(environment["YIMI_MODEL_SETTINGS_TEXT_PROVIDER"])
        let textModel = try XCTUnwrap(environment["YIMI_MODEL_SETTINGS_TEXT_MODEL"])
        let effort = try XCTUnwrap(environment["YIMI_MODEL_SETTINGS_EFFORT"])
        let callProvider = try XCTUnwrap(environment["YIMI_MODEL_SETTINGS_CALL_PROVIDER"])
        let callModel = try XCTUnwrap(environment["YIMI_MODEL_SETTINGS_CALL_MODEL"])
        let voice = try XCTUnwrap(environment["YIMI_MODEL_SETTINGS_VOICE"])
        for role in ["brain", "call", "delegation"] {
            let prefix = "modelSettings.route." + role
            for (field, choice) in [("provider", role == "call" ? callProvider : textProvider),
                                    ("model", role == "call" ? callModel : textModel),
                                    ("option", role == "call" ? voice : effort)] {
                let picker = app.descendants(matching: .any)[prefix + "." + field].firstMatch
                for _ in 0..<5 where !picker.isHittable { app.swipeUp() }
                XCTAssertTrue(picker.waitForExistence(timeout: 20)); XCTAssertTrue(picker.isEnabled); picker.tap()
                let button = app.buttons[choice].firstMatch
                let item = button.waitForExistence(timeout: 3) ? button : app.staticTexts[choice].firstMatch
                XCTAssertTrue(item.waitForExistence(timeout: 10)); item.tap()
            }
            let review = app.navigationBars["确认更改"]
            XCTAssertTrue(review.waitForExistence(timeout: 20)); shot(role + "-picker-review")
            app.buttons["modelSettings.review.cancel"].tap()
            XCTAssertTrue(review.waitForNonExistence(timeout: 10))
        }
    }

    func testResumeWithUnavailableBrain() throws {
        try XCTSkipUnless(environment["YIMI_MODEL_SETTINGS_MUTATE"] == "1" && environment["YIMI_MODEL_SETTINGS_BRAIN_UNAVAILABLE"] == "1",
                          "Prepare paused work and an unavailable brain to verify a signed resume")
        let resume = app.buttons["modelSettings.usage.resume"]
        if !resume.isHittable { app.swipeUp() }
        XCTAssertTrue(resume.waitForExistence(timeout: 10)); XCTAssertTrue(resume.isEnabled)
        shot("brain-unavailable-resume-available")
        resume.tap()
        XCTAssertTrue(app.navigationBars["确认更改"].waitForExistence(timeout: 15))
        app.buttons["modelSettings.review.confirm"].tap()
        // The owner completes real Face ID; the test never injects a biometric result.
        XCTAssertTrue(app.navigationBars["确认更改"].waitForNonExistence(timeout: 60))
        shot("resume-receipt")
    }

    func testAuthorizeExactPendingMac() throws {
        try XCTSkipUnless(environment["YIMI_MODEL_SETTINGS_MUTATE"] == "1", "Explicit lead mutation run only")
        let deviceID = try XCTUnwrap(environment["YIMI_MODEL_SETTINGS_MAC_ID"])
        let fingerprint = try XCTUnwrap(environment["YIMI_MODEL_SETTINGS_MAC_FINGERPRINT"])
        app.buttons["更多设置"].tap()
        app.buttons["授权 Mac"].firstMatch.tap()
        let authorize = app.buttons["modelSettings.authorize." + deviceID]
        if !authorize.isHittable { app.swipeUp() }
        XCTAssertTrue(authorize.waitForExistence(timeout: 20))
        XCTAssertTrue(app.staticTexts[fingerprint].exists, "Compare the exact fingerprint supplied from this Mac")
        authorize.tap()
        XCTAssertTrue(app.navigationBars["确认更改"].waitForExistence(timeout: 15))
        app.buttons["modelSettings.review.confirm"].tap()
        XCTAssertTrue(app.navigationBars["确认更改"].waitForNonExistence(timeout: 60))
        shot("mac-authorization-receipt")
    }

    private func shot(_ name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = "model-settings-" + name; attachment.lifetime = .keepAlways; add(attachment)
    }
}
