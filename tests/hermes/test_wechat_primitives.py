"""Compile primitives; test CLI and injected permission snapshots without GUI access."""
import json
import importlib.util
from pathlib import Path
import shutil
import subprocess
import sys

import pytest


SCRIPTS = (Path(__file__).resolve().parents[2]
           / "integrations/hermes/personal_aios/errands/wechat/scripts")
pytestmark = pytest.mark.skipif(sys.platform != "darwin", reason="macOS frameworks required")

# Every malformed input below is rejected before app, AX or clipboard access.
CASES = [
    ("activate", 0, []),
    ("ax-read", 0, []),
    ("paste", 0, []),
    ("ax-write", 3, [
        (["unknown", "搜索", "draft"], "Expected search or input"),
        (["search", "wrong-title", "draft"], "Invalid AXTextArea title"),
        (["input", "搜索", "draft"], "Invalid AXTextArea title"),
        (["input", "", "draft"], "Invalid AXTextArea title"),
    ]),
    ("click", 2, [
        (["not-a-number", "0"], "Expected finite screen coordinates"),
        (["nan", "0"], "Expected finite screen coordinates"),
        (["0", "inf"], "Expected finite screen coordinates"),
    ]),
    ("clipboard", 2, [
        (["unknown", "/unused"], "Expected operation and absolute path"),
        (["save", "relative"], "Expected operation and absolute path"),
    ]),
    ("key", 1, [(["unknown"], "Unsupported key")]),
    ("restore", 1, [
        (["0"], "Expected positive PID"),
        (["-1"], "Expected positive PID"),
        (["2147483648"], "Expected positive PID"),
    ]),
    ("screenshot", 2, [
        (["0", "/unused.png"], "Expected positive window ID and absolute PNG path"),
        (["1", "relative.png"], "Expected positive window ID and absolute PNG path"),
        (["1", "/unused.jpg"], "Expected positive window ID and absolute PNG path"),
    ]),
]


def invoke(binary, args, expected_status):
    result = subprocess.run([str(binary), *args], capture_output=True, text=True, timeout=10)
    assert result.returncode == expected_status, result.stderr
    assert len(result.stdout.splitlines()) == 1, result.stdout
    payload = json.loads(result.stdout)
    assert payload["ok"] is (expected_status == 0)
    return payload


@pytest.fixture(scope="module")
def swift_module_cache(tmp_path_factory):
    return tmp_path_factory.mktemp("wechat-swift-module-cache")


@pytest.mark.parametrize("name,count,malformed", CASES, ids=[case[0] for case in CASES])
def test_primitive_cli_contract(tmp_path, swift_module_cache, name, count, malformed):
    binary = tmp_path / name
    sources = [SCRIPTS / "Support.swift", SCRIPTS / f"{name}.swift"]
    if name in {"ax-read", "ax-write"}:
        sources.append(SCRIPTS / "AX.swift")
    compiled = subprocess.run(
        ["/usr/bin/swiftc", "-module-cache-path", str(swift_module_cache),
         *map(str, sources), "-o", str(binary)],
        capture_output=True, text=True, timeout=120,
    )
    assert compiled.returncode == 0, compiled.stderr

    help_result = invoke(binary, ["--help"], 0)
    assert help_result["usage"].split()[0] == name
    assert "error" not in help_result

    wrong_count = ["--invalid"] if count == 0 else []
    assert "usage:" in invoke(binary, wrong_count, 1)["error"]
    for args, error in malformed:
        result = invoke(binary, args, 1)
        assert error in result["error"]
        assert "usage" not in result


@pytest.fixture(scope="module")
def wechat_in_background(tmp_path_factory, swift_module_cache):
    """The AX primitives built against a stand-in WeChat that runs but is never frontmost (the probe itself)."""
    folder = tmp_path_factory.mktemp("wechat-in-background")
    support = (SCRIPTS / "Support.swift").read_text()
    for real, stand_in in [
        ('NSRunningApplication.runningApplications(withBundleIdentifier: "com.tencent.xinWeChat").first',
         "Optional(NSRunningApplication.current)"),
        ("try frontmostPID() == app.processIdentifier", "false"),
    ]:
        assert support.count(real) == 1
        support = support.replace(real, stand_in)
    (folder / "Support.swift").write_text(support)
    binaries = {}
    for name in ("ax-read", "ax-write"):
        binaries[name] = folder / name
        compiled = subprocess.run(
            ["/usr/bin/swiftc", "-module-cache-path", str(swift_module_cache), str(folder / "Support.swift"),
             str(SCRIPTS / "AX.swift"), str(SCRIPTS / f"{name}.swift"), "-o", str(binaries[name])],
            capture_output=True, text=True, timeout=120,
        )
        assert compiled.returncode == 0, compiled.stderr
    return binaries


def test_writing_wechat_ax_requires_the_front(wechat_in_background):
    write = invoke(wechat_in_background["ax-write"], ["search", "搜索", "fixture"], 1)
    assert "WeChat is not frontmost; no input posted" in write["error"]


def _build_read_probe(tmp_path, swift_module_cache, fake_swift, name="read"):
    source = tmp_path / f"{name}.swift"
    ax = (SCRIPTS / "AX.swift").read_text()
    helpers = ax[ax.index("func attr"):ax.index("func axWindows")]
    obs = ax[ax.index("func frame"):ax.index("// Capture a single window")]
    source.write_text(
        "import Foundation\nimport CoreGraphics\n"
        + helpers + "\n" + obs + "\n"
        + (SCRIPTS / "ax-read.swift").read_text().replace("import AppKit", "")
    )
    fake = tmp_path / f"{name}_fake.swift"
    fake.write_text(fake_swift)
    binary = tmp_path / name
    compiled = subprocess.run(
        ["/usr/bin/swiftc", "-module-cache-path", str(swift_module_cache),
         str(fake), str(source), "-o", str(binary)],
        capture_output=True, text=True, timeout=120,
    )
    assert compiled.returncode == 0, compiled.stderr
    return binary


_READ_FAKE_HEADER = '''import Foundation
import CoreGraphics
let kCGWindowLayer = "layer", kCGWindowNumber = "id", kCGWindowBounds = "bounds", kCGWindowName = "name"
let kAXRoleAttribute = "role", kAXTextAreaRole = "AXTextArea", kAXTitleAttribute = "title"
let kAXValueAttribute = "value", kAXChildrenAttribute = "children", kAXPositionAttribute = "position", kAXSizeAttribute = "size"
enum AXError: Error { case success, attributeUnsupported, noValue }
enum AXValueType { case cgPoint, cgSize }
final class AXValue {
    let point: CGPoint; let size: CGSize
    init(point: CGPoint = .zero, size: CGSize = .zero) { self.point = point; self.size = size }
}
func AXValueGetValue(_ value: AXValue, _ type: AXValueType, _ output: UnsafeMutableRawPointer) -> Bool {
    switch type {
    case .cgPoint: output.assumingMemoryBound(to: CGPoint.self).pointee = value.point
    case .cgSize: output.assumingMemoryBound(to: CGSize.self).pointee = value.size
    }
    return true
}
final class AXUIElement {
    var values: [String: AnyObject] = [:]
    init(_ values: [String: AnyObject] = [:]) { self.values = values }
}
func AXUIElementCopyAttributeValue(_ node: AXUIElement, _ key: CFString, _ output: inout CFTypeRef?) -> AXError {
    if let v = node.values[key as String] { output = v; return .success }
    output = nil; return .noValue
}
enum Failure: Error { case message(String) }
func require(_ condition: Bool, _ message: String) throws { if !condition { throw Failure.message(message) } }
func wechat() throws -> Int { 1 }
func run(_ usage: String, counts: [Int], _ body: ([String]) throws -> [String: Any]) {
    let result = try! body([]).merging(["ok": true]) { _, new in new }
    print(String(data: try! JSONSerialization.data(withJSONObject: result), encoding: .utf8)!)
}
'''


def test_read_uses_recognized_chat_text_without_activating(tmp_path, swift_module_cache):
    binary = _build_read_probe(tmp_path, swift_module_cache, _READ_FAKE_HEADER + '''
func axWindows(_ app: Int) throws -> [AXUIElement] { [] }
func windows(_ app: Int) -> [[String: Any]] {
    [["layer": 0, "id": CGWindowID(1), "name": "微信", "bounds": ["X": CGFloat(0), "Y": CGFloat(0), "Width": CGFloat(800), "Height": CGFloat(600)]]]
}
func recognizedWindowText(_ id: CGWindowID) throws -> [(text: String, box: CGRect)] {
    [("Later", CGRect(x: 0.5, y: 0.3, width: 0.2, height: 0.04)),
     ("Alice", CGRect(x: 0.4, y: 0.94, width: 0.2, height: 0.04)),
     // 11-10: a chat-list time left of the name and a time divider sit lower in the header band (RQ-312).
     ("03:33", CGRect(x: 0.31, y: 0.885, width: 0.05, height: 0.03)),
     ("03:34", CGRect(x: 0.62, y: 0.89, width: 0.05, height: 0.03)),
     ("Earlier", CGRect(x: 0.5, y: 0.7, width: 0.2, height: 0.04)),
     ("Unsent draft", CGRect(x: 0.5, y: 0.05, width: 0.2, height: 0.04)),
     ("Other conversation", CGRect(x: 0.1, y: 0.7, width: 0.1, height: 0.04))]
}
''', name="read_ocr")
    payload = invoke(binary, [], 0)
    assert payload["content_exposed"] is True
    window = payload["windows"][0]
    assert window["content_exposed"] is True
    assert window["chat_titles"] == ["Alice"]
    assert window["recent_visible_messages"] == ["Earlier", "Later"]


def test_read_prefers_matched_ax_window_over_ocr_noise(tmp_path, swift_module_cache):
    binary = _build_read_probe(tmp_path, swift_module_cache, _READ_FAKE_HEADER + '''
func axWindows(_ app: Int) throws -> [AXUIElement] {
    let input = AXUIElement([kAXRoleAttribute: kAXTextAreaRole as NSString, kAXTitleAttribute: "Alice" as NSString])
    let search = AXUIElement([kAXRoleAttribute: kAXTextAreaRole as NSString, kAXTitleAttribute: "搜索" as NSString])
    let msg1 = AXUIElement([kAXRoleAttribute: "AXStaticText" as NSString, kAXTitleAttribute: "第一条消息" as NSString])
    let msg2 = AXUIElement([kAXRoleAttribute: "AXStaticText" as NSString, kAXTitleAttribute: "最新回复" as NSString])
    let list = AXUIElement([kAXRoleAttribute: "AXList" as NSString, kAXTitleAttribute: "消息" as NSString,
                            kAXChildrenAttribute: [msg1, msg2] as NSArray])
    let matched = AXUIElement([kAXRoleAttribute: "AXWindow" as NSString, kAXTitleAttribute: "微信" as NSString,
                               kAXPositionAttribute: AXValue(point: CGPoint(x: 111, y: 126)),
                               kAXSizeAttribute: AXValue(size: CGSize(width: 989, height: 725)),
                               kAXChildrenAttribute: [search, input, list] as NSArray])
    let wrongFrame = AXUIElement([kAXRoleAttribute: "AXWindow" as NSString, kAXTitleAttribute: "微信" as NSString,
                                  kAXPositionAttribute: AXValue(point: CGPoint(x: 500, y: 500)),
                                  kAXSizeAttribute: AXValue(size: CGSize(width: 400, height: 400)),
                                  kAXChildrenAttribute: [AXUIElement([kAXRoleAttribute: kAXTextAreaRole as NSString, kAXTitleAttribute: "错误联系人" as NSString])] as NSArray])
    return [matched, wrongFrame]
}
func windows(_ app: Int) -> [[String: Any]] {
    [["layer": 0, "id": CGWindowID(1), "name": "微信", "bounds": ["X": CGFloat(111), "Y": CGFloat(126), "Width": CGFloat(989), "Height": CGFloat(725)]],
     ["layer": 0, "id": CGWindowID(2), "name": "微信", "bounds": ["X": CGFloat(0), "Y": CGFloat(0), "Width": CGFloat(800), "Height": CGFloat(600)]]]
}
func recognizedWindowText(_ id: CGWindowID) throws -> [(text: String, box: CGRect)] {
    // Window 1 OCR would misread the "+" button as "十"; window 2 has no matching AX frame so falls back to OCR.
    if id == 1 { return [("十", CGRect(x: 0.324, y: 0.94, width: 0.02, height: 0.03))] }
    return [("FallbackChat", CGRect(x: 0.4, y: 0.94, width: 0.2, height: 0.04)),
            ("OCR msg", CGRect(x: 0.5, y: 0.5, width: 0.2, height: 0.04))]
}
''', name="read_ax")
    payload = invoke(binary, [], 0)
    assert payload["content_exposed"] is True
    matched, fallback = payload["windows"]
    assert matched["chat_titles"] == ["Alice"]
    assert matched["recent_visible_messages"] == ["第一条消息", "最新回复"]
    assert fallback["chat_titles"] == ["FallbackChat"]
    assert fallback["recent_visible_messages"] == ["OCR msg"]


def test_send_primitive_compiles_as_installed(tmp_path, swift_module_cache):
    sources = [SCRIPTS / f"{name}.swift" for name in ("Support", "ax-send", "AX", "Send", "Attachment")]
    compiled = subprocess.run(["/usr/bin/swiftc", "-module-cache-path", str(swift_module_cache),
                               *map(str, sources), "-o", str(tmp_path / "ax-send")], capture_output=True, text=True, timeout=120)
    assert compiled.returncode == 0, compiled.stderr


def permission_node(text="", role="AXWindow", subrole="AXDialog", children=()):
    return dict(role=role, subrole=subrole, text=text, children=list(children))


def permission_window(node, bundle="com.apple.UserNotificationCenter", system=True):
    return dict(app="UserNotificationCenter", bundle=bundle, system=system, nodes=[node])


@pytest.fixture(scope="module")
def permission_probe(tmp_path_factory, swift_module_cache):
    folder = tmp_path_factory.mktemp("wechat-permission-probe")
    source = folder / "Probe.swift"
    source.write_text('''import Foundation
@main enum Probe {
    static func main() {
        run("probe <snapshot-json>", counts: [1]) { args in
            if args[0] == "read-error" {
                try requireNoPermissionDialog { throw Failure.message("synthetic AX read failed") }
            }
            let windows = try JSONDecoder().decode([PermissionWindow].self, from: Data(args[0].utf8))
            try requireNoPermissionDialog { windows }
            return ["posted": true]
        }
    }
}
''')
    binary = folder / "probe"
    compiled = subprocess.run(
        ["/usr/bin/swiftc", "-module-cache-path", str(swift_module_cache),
         str(SCRIPTS / "Support.swift"), str(source), "-o", str(binary)],
        capture_output=True, text=True, timeout=120,
    )
    assert compiled.returncode == 0, compiled.stderr
    return binary


@pytest.mark.parametrize("request_text", [
    '“依米”想要控制“访达”。允许控制将提供对“访达”中文稿和数据的访问权限。',
    '“依米”想要录制此电脑的屏幕和音频。',
    '“Yimi” would like to access the microphone.',
    '“Yimi” wants to control “Finder”.',
    'Screen & System Audio Recording: Yimi',
    '屏幕与系统音频录制：“依米”',
])
def test_permission_overlay_refuses_even_with_wechat_focus(permission_probe, request_text):
    # The visible system overlay is independent of the frontmost application.
    snapshot = [permission_window(permission_node(request_text))]
    result = invoke(permission_probe, [json.dumps(snapshot)], 1)
    assert request_text in result["error"]
    assert "Waiting for owner" in result["error"]
    assert "All choices, including denial and Escape" in result["error"]
    assert "posted" not in result


@pytest.mark.parametrize("snapshot", [
    [],
    [permission_window(permission_node("确认发送文件？", children=[permission_node("允许", role="AXButton")]))],
    [permission_window(permission_node('Yimi would like to access the microphone.'), bundle="com.tencent.xinWeChat")],
    [permission_window(permission_node('Yimi would like to access the microphone.'), system=False)],
    [permission_window(permission_node('Yimi would like to access the microphone.', subrole="AXStandardWindow"))],
    [permission_window(permission_node(children=[permission_node("Allow", role="AXButton"), permission_node("Don't Allow", role="AXButton")]))],
])
def test_ordinary_windows_and_button_words_are_allowed(permission_probe, snapshot):
    assert invoke(permission_probe, [json.dumps(snapshot)], 0)["posted"] is True


def test_nested_permission_sheet_and_split_ax_labels(permission_probe):
    sheet = permission_node(role="AXSheet", subrole="", children=[
        permission_node('“依米”想要', role="AXStaticText", subrole=""),
        permission_node('控制“访达”', role="AXStaticText", subrole=""),
        permission_node("不允许", role="AXButton", subrole=""),
    ])
    window = permission_node(subrole="AXStandardWindow", children=[sheet])
    result = invoke(permission_probe, [json.dumps([permission_window(window)])], 1)
    assert "依米" in result["error"] and "访达" in result["error"]

@pytest.mark.parametrize("bundle", ["com.apple.coreservices.uiagent", "com.apple.SecurityAgent",
    "com.apple.universalaccessAuthWarn", "com.apple.screencaptureui", "com.apple.LocalAuthentication.UIAgent"])
def test_system_permission_hosts(permission_probe, bundle):
    snapshot = [permission_window(permission_node('Yimi wants to access the camera.'), bundle=bundle)]
    assert "camera" in invoke(permission_probe, [json.dumps(snapshot)], 1)["error"]


def test_permission_snapshot_read_failure_propagates(permission_probe):
    result = invoke(permission_probe, ["read-error"], 1)
    assert "synthetic AX read failed" in result["error"]
    assert "posted" not in result


def test_versioned_install_reuses_binaries_and_rebuilds_changed_sources(tmp_path, monkeypatch):
    spec = importlib.util.spec_from_file_location("wechat_install", SCRIPTS / "install.py")
    installer = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(installer)
    root = tmp_path / "skill"
    shutil.copytree(SCRIPTS.parent, root)
    key = installer.source_key(root)
    assert key == (root / "references/cache-key.txt").read_text().strip()
    compilations = []

    def compile_binary(command, check):
        compilations.append(command)
        binary = Path(command[-1])
        binary.write_text("compiled fixture")
        binary.chmod(0o700)
        (binary.parent / "modules").mkdir(exist_ok=True)

    monkeypatch.setattr(installer.subprocess, "run", compile_binary)
    cache = tmp_path / "cache"
    first = installer.install(root, cache, key)
    assert first["compiled"] and len(compilations) == len(installer.ENTRIES)
    binary = Path(first["path"]) / "activate"
    before = binary.stat().st_mtime_ns
    assert not installer.install(root, cache, key)["compiled"]
    assert binary.stat().st_mtime_ns == before and len(compilations) == len(installer.ENTRIES)
    # A new skill version has a different address; the previous working version stays usable.
    source = root / "scripts/activate.swift"
    source.write_text(source.read_text() + "\n// changed version\n")
    new_key = installer.source_key(root)
    second = installer.install(root, cache, new_key)
    assert second["compiled"] and second["path"] != first["path"]
    assert len(compilations) == 2 * len(installer.ENTRIES)
    assert binary.stat().st_mtime_ns == before
    with pytest.raises(ValueError, match="Source key differs"):
        installer.install(root, cache, "0" * 64)
    assert not (cache / ("0" * 64)).exists()
