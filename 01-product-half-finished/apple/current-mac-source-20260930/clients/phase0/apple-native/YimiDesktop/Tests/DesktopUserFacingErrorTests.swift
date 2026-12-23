import Foundation
import DesktopKit
import XCTest
import LocalAuthentication

@MainActor final class DesktopUserFacingErrorTests: XCTestCase {
    func testKnownInputAndPairingErrorsKeepSafeGuidance() {
        XCTAssertEqual(DesktopUserFacingError.message(DesktopComposer.InputError.folder), "文件夹请到设置里添加")
        XCTAssertEqual(DesktopUserFacingError.message(DesktopComposer.InputError.limit), "每条消息最多添加 10 个文件")
        XCTAssertEqual(DesktopUserFacingError.message(DesktopPairingError.rejected(403)), "二维码已失效 · 请在 Mac 上刷新")
        XCTAssertFalse(DesktopUserFacingError.message(DesktopPairingError.rejected(503)).contains("503"))
    }
    func testTypedFailuresGiveActionableChinese() {
        XCTAssertTrue(DesktopUserFacingError.message(CentralTextError.contextChanged()).contains("确认结果"))
        XCTAssertTrue(DesktopUserFacingError.message(MediaPermissionError.microphoneDenied).contains("系统设置"))
        XCTAssertEqual(DesktopUserFacingError.message(DesktopError.sensitivePath("/secret")), DesktopUserFacingError.code("GUARD_SENSITIVE_PATH"))
        XCTAssertTrue(DesktopUserFacingError.message(URLError(.timedOut)).contains("网络"))
        XCTAssertTrue(DesktopUserFacingError.message(CocoaError(.fileWriteOutOfSpace)).contains("磁盘空间"))
    }
    func testVoiceConfirmationRefusalsExplainUpgradeExpiryAndUnknownResult() {
        for code in ["VOICE_CONFIRMATION_APP_UPDATE_REQUIRED", "VOICE_CONFIRMATION_BIOMETRIC_INVALID", "FORMAL_VOICE_CONFIRM_INPUT_INVALID"] {
            let message = DesktopUserFacingError.message(CentralVoiceprintFailure(code: code))
            XCTAssertTrue(message.contains("更新") || message.contains("升级"))
            XCTAssertTrue(message.contains("Mac")); XCTAssertFalse(message.contains("手机")); XCTAssertFalse(message.contains(code))
        }
        for (code, word) in [("VOICE_CONFIRMATION_ALREADY_DECIDED", "已处理"), ("VOICE_CONFIRMATION_EXPIRED", "已过期")] {
            let message = DesktopUserFacingError.message(CentralVoiceprintFailure(code: code))
            XCTAssertTrue(message.contains(word)); XCTAssertFalse(message.contains("重试"), "the card leaves with the server's next snapshot")
        }
        XCTAssertTrue(DesktopUserFacingError.message(CentralVoiceprintFailure(code: "VOICE_CONFIRMATION_TIMEOUT")).contains("还没收到"))
    }
    func testTouchIDCancellationAndFailureDoNotClaimAConfirmationWasSubmitted() {
        for code in [LAError.Code.userCancel, .systemCancel, .appCancel, .authenticationFailed] {
            XCTAssertTrue(DesktopUserFacingError.message(LAError(code)).contains("没有提交确认"))
        }
        let unavailable = DesktopUserFacingError.message(LAError(.biometryNotAvailable))
        XCTAssertTrue(unavailable.contains("这台 Mac"))
        XCTAssertTrue(unavailable.contains("iPhone"))
    }
    func testAndroidHostErrorsPreserveActionableReasonsAndRedactRawCommandOutput() {
        XCTAssertEqual(DesktopUserFacingError.message(AndroidHostError.unavailable("请先开启安卓手机")), "请先开启安卓手机")
        XCTAssertEqual(DesktopUserFacingError.message(AndroidHostError.verification("redroid.img")), "安卓手机组件下载后校验失败：redroid.img")
        let commandMessage = DesktopUserFacingError.message(AndroidHostError.command("/private/tmp/limactl", 127, "raw stderr secret"))
        XCTAssertEqual(commandMessage, "安卓手机后台操作失败，请重试。")
        XCTAssertFalse(commandMessage.contains("limactl"))
        XCTAssertFalse(commandMessage.contains("secret"))
    }
    func testUnknownErrorsAndCodesNeverExposeRawDescriptions() {
        struct Untrusted: LocalizedError { var errorDescription: String? { "secret-token /private/file raw_failure" } }
        let fallback = DesktopUserFacingError.code(nil)
        XCTAssertEqual(DesktopUserFacingError.message(Untrusted()), fallback)
        XCTAssertEqual(DesktopUserFacingError.message(NSError(domain: "backend", code: 1, userInfo: [NSLocalizedDescriptionKey: "secret"])), fallback)
        XCTAssertEqual(DesktopUserFacingError.code("NEW_RAW_FAILURE"), fallback)
        XCTAssertTrue(DesktopUserFacingError.code("GUARD_PATH_NOT_AUTHORIZED").contains("设置"))
    }

    func testContextChangedCarriesTheThrowSiteWithoutPuttingItInTheMessage() {
        let expectedLine = UInt(#line + 1)
        let failure = CentralTextError.contextChanged()
        guard case let .contextChanged(fileID, line) = failure else { return XCTFail("Missing source site") }
        XCTAssertEqual(fileID, #fileID)
        XCTAssertEqual(line, expectedLine)
        XCTAssertEqual(String(describing: failure), "contextChanged", "Other clients must not expose diagnostic metadata")
        XCTAssertEqual(DesktopUserFacingError.message(failure), "连接有变化，请先在对话里确认结果，再决定是否重试。")
    }
}
