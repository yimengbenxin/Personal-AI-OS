#!/usr/bin/env python3
"""Offline N15/N16 client decoding probe for a call item produced by Timeline."""

from pathlib import Path
import json
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]
BASE = "07846c83538f9a98db397996b651158b3fe3c2e9"
APPLE = Path("01-product-half-finished/apple/current-mac-source-20260930/clients/phase0/apple-native/PersonalAIOSPhase0/OpenSource/apple-health-exporter/app")
WIRE = APPLE / "Core/AssistantCentralTextWire.swift"
TIMELINE = APPLE / "Core/AssistantTerminalTimeline.swift"
WATCH_YIMI = APPLE / "WatchShared/WatchYimiMessages.swift"
WATCH_PACKET = APPLE / "Shared/WatchAssistantPacket.swift"
CONTRACT = APPLE / "Contracts/terminal-message.v1.json"
INTEGRATION = ROOT / "01-product-half-finished/backend/services/personal-aios-integration"

NODE = r'''import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Timeline} from './src/timeline.ts';
const directory = mkdtempSync(join(tmpdir(), 'n16-client-decoder-'));
try {
  const timeline = new Timeline({directory, now: () => 1730000000000, fanout_classes: []}, {}, async () => {}, {readOnly: async () => true});
  timeline.append({principal_id: 'owner', item_id: 'n16-call-main-agent', kind: 'yimi', via: 'call',
    text: 'synthetic main-agent answer', at_ms: 1730000000000, source_class: 'iphone',
    call: {id: 'n16-call-1', turn: 3, role: 'main_agent'}});
  const item = timeline.page('owner').items[0];
  await timeline.close();
  process.stdout.write(JSON.stringify(item));
} finally { rmSync(directory, {recursive: true, force: true}); }
'''


def git_show(path: Path) -> str:
    return subprocess.run(["git", "show", f"{BASE}:{path.as_posix()}"], cwd=ROOT,
                          text=True, capture_output=True, check=True).stdout


def server_item() -> dict:
    return json.loads(subprocess.run(["node", "--input-type=module", "-e", NODE], cwd=INTEGRATION,
                                     check=True, capture_output=True, text=True).stdout)


def declaration(source: str, name: str) -> str:
    start = source.index(f"struct {name}:")
    opening = source.index("{", start)
    depth = 0
    for index in range(opening, len(source)):
        if source[index] == "{":
            depth += 1
        elif source[index] == "}":
            depth -= 1
            if depth == 0:
                return source[start:index + 1]
    raise ValueError(f"unterminated Swift declaration: {name}")


def swift_probe(item: dict, old_schema: dict, new_schema: dict) -> str:
    current = (ROOT / TIMELINE).read_text()
    old = git_show(TIMELINE)
    old_decoder = declaration(old, "CentralTimelineItem").replace("CentralTimelineItem", "N15TimelineItem")
    new_types = declaration(current, "CentralTimelineCall") + "\n" + declaration(current, "CentralTimelineItem")
    new_types = new_types.replace("CentralTimelineCall", "N16TimelineCall").replace("CentralTimelineItem", "N16TimelineItem")
    attachment = declaration(current, "CentralTimelineAttachment")
    def validator_source(source: str) -> str:
        start = source.index("    private static func valid(")
        end = source.index("    static var voiceTopic", start)
        return source[start:end].rstrip()

    validator = validator_source((ROOT / WIRE).read_text())
    if validator_source(git_show(WIRE)) != validator:
        raise AssertionError("N15 and N16 Swift contract validators differ; review this probe before use")
    watch_old, watch_new = git_show(WATCH_YIMI), (ROOT / WATCH_YIMI).read_text()
    packet_old, packet_new = git_show(WATCH_PACKET), (ROOT / WATCH_PACKET).read_text()
    if watch_old != watch_new or packet_old != packet_new:
        raise AssertionError("N15 and N16 Watch projection decoders differ; review this probe before use")
    harness = f'''import Foundation
import CoreFoundation

{attachment}
{old_decoder}
{new_types}

private struct ImmutableContract {{
    private let value: [String: Any]
    init(_ value: [String: Any]) {{ self.value = value }}
    subscript(_ key: String) -> Any? {{ value[key] }}
}}
enum WireContractHarness {{
    private static let contract: ImmutableContract? = nil
{validator}
    static func accepts(_ item: Any, schema: [String: Any]) -> Bool {{
        guard let defs = schema["$defs"] as? [String: [String: Any]], let itemSchema = defs["timeline_item"] else {{ return false }}
        return valid(item, itemSchema, source: ImmutableContract(schema))
    }}
}}

@main struct Probe {{
    static func main() throws {{
        let itemData = try Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1]))
        let item = try JSONDecoder().decode(N15TimelineItem.self, from: itemData)
        let current = try JSONDecoder().decode(N16TimelineItem.self, from: itemData)
        let oldRoundTrip = try JSONSerialization.jsonObject(with: JSONEncoder().encode(item)) as! [String: Any]
        let currentRoundTrip = try JSONSerialization.jsonObject(with: JSONEncoder().encode(current)) as! [String: Any]
        guard item.via == "call", oldRoundTrip["call"] == nil else {{ throw ProbeError.failed("N15 result did not show accepted-but-dropped call metadata") }}
        guard current.via == "call", current.call?.id == "n16-call-1", current.call?.turn == 3,
              current.call?.role == "main_agent", currentRoundTrip["call"] != nil else {{ throw ProbeError.failed("N16 decoder did not preserve call metadata") }}
        let object = try JSONSerialization.jsonObject(with: itemData)
        let oldSchema = try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[2]))) as! [String: Any]
        let newSchema = try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[3]))) as! [String: Any]
        guard oldSchema["version"] as? Int == 4, newSchema["version"] as? Int == 5,
              !WireContractHarness.accepts(object, schema: oldSchema), WireContractHarness.accepts(object, schema: newSchema) else {{ throw ProbeError.failed("v4/v5 contract validation mismatch") }}
        print("N15 iPhone/Mac Codable: accepted via=call; call metadata dropped")
        print("N16 iPhone/Mac Codable: accepted via=call; id/turn/role preserved")
        print("N15/N16 Swift contract validator: same function; v4 rejected; v5 accepted")
        let watchValue: [String: Any] = ["version": 1, "kind": "yimi_state", "rev": 1, "link": "ok",
            "scope": ["watch_device_id": "00000000-0000-0000-0000-000000000001", "pair_version": "1"],
            "latest": ["card_id": current.item_id, "title": "依米", "lines": [current.text], "created_at": current.at, "kind": "call"],
            "question": NSNull(), "errands": [], "care": NSNull(), "payment_pending": ["count": 0, "summary": ""], "ride": NSNull()]
        let watchData = try JSONSerialization.data(withJSONObject: watchValue)
        let watch = try WatchYimiState.decodeStrict(watchData)
        guard watch.latest?.kind == .call, watch.latest?.lines.first == current.text else {{ throw ProbeError.failed("Watch call projection was not preserved") }}
        print("N15/N16 Watch strict decoder: same source; projected call reply accepted")
    }}
}}
enum ProbeError: Error {{ case failed(String) }}
'''
    with tempfile.TemporaryDirectory(prefix="n16-v5-decoder-") as temp:
        tempdir = Path(temp)
        (tempdir / "probe.swift").write_text(harness)
        item_path, old_path, new_path = (tempdir / name for name in ("item.json", "n15-schema.json", "n16-schema.json"))
        item_path.write_text(json.dumps(item))
        old_path.write_text(json.dumps(old_schema))
        new_path.write_text(json.dumps(new_schema))
        binary = tempdir / "probe"
        subprocess.run(["swiftc", str(WATCH_PACKET), str(WATCH_YIMI), str(tempdir / "probe.swift"), "-o", str(binary)],
                       cwd=ROOT, check=True, capture_output=True, text=True)
        return subprocess.run([str(binary), str(item_path), str(old_path), str(new_path)],
                              cwd=ROOT, check=True, capture_output=True, text=True).stdout


def main() -> None:
    item = server_item()
    old_schema = json.loads(git_show(CONTRACT))
    new_schema = json.loads((ROOT / CONTRACT).read_text())
    if item.get("call") != {"id": "n16-call-1", "turn": 3, "role": "main_agent"}:
        raise AssertionError("real Timeline output did not contain the expected v5 call item")
    print(f"server Timeline.page item: {item['item_id']} seq={item['seq']} via={item['via']} call=main_agent")
    print(swift_probe(item, old_schema, new_schema), end="")


def test_server_call_item_matches_v5_contract_and_client_decoder_source():
    item = server_item()
    schema = json.loads((ROOT / CONTRACT).read_text())
    definitions = schema["$defs"]
    item_schema = definitions["timeline_item"]
    call_schema = definitions["timeline_call"]
    assert schema["version"] == 7  # the ledger (hotfix 44) moved terminal-message to v7
    assert "call" in item_schema["properties"]["via"]["enum"]
    assert item_schema["properties"]["call"]["$ref"] == "#/$defs/timeline_call"
    assert set(item) <= set(item_schema["properties"])
    assert set(item["call"]) <= set(call_schema["properties"])
    assert item["via"] == "call" and item["call"]["role"] == "main_agent"
    source = (ROOT / TIMELINE).read_text()
    assert "id: String; let turn: Int?; let role: String?; let duration_ms: Int?" in declaration(source, "CentralTimelineCall")
    assert "var call: CentralTimelineCall? = nil" in declaration(source, "CentralTimelineItem")


if __name__ == "__main__":
    main()
