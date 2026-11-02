"""Run the source DTO contract without Apple UI, simulator, or device access."""
import pathlib
import shutil
import subprocess
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
CORE = ROOT / '01-product-half-finished/apple/current-mac-source-20260930/clients/phase0/apple-native/PersonalAIOSPhase0/OpenSource/apple-health-exporter/app/Core'


@unittest.skipUnless(shutil.which('swiftc'), 'Swift compiler required')
class ModelParametersExtraBodyTests(unittest.TestCase):
    def test_quarantined_settings_expose_an_explicit_owner_state(self):
        parameters = (CORE / 'AssistantModelSettings.swift').read_text().split('struct ModelSettingsDraft:', 1)[0]
        wire = (CORE / 'AssistantModelSettingsWire.swift').read_text()
        value = wire[wire.index('    indirect enum Value:'):wire.index('    struct Challenge:')]
        probe = '''
let group = ModelSettingsGroup(desired: 3, effective: 2, status: "failed", error: "MODEL_SETTINGS_QUARANTINED")
let snapshot = ModelSettingsSnapshot(environment_id: "fixture", revision: 3, desired: 3, groups: ["brain": group])
precondition(snapshot.activationText == "设置已隔离，请检查存储审计后重新配置")
let integrity = ModelSettingsIntegrity(status: "quarantined", blocked: false, object_count: 1, objects: [])
precondition(integrity.notice.contains("部分存储记录已隔离"))
let decoded = try JSONDecoder().decode(ModelSettingsIntegrity.self, from: JSONEncoder().encode(integrity))
precondition(decoded == integrity)
'''
        with tempfile.TemporaryDirectory(prefix='n16-native-integrity-') as folder:
            folder = pathlib.Path(folder)
            source = folder / 'main.swift'
            source.write_text(parameters + '\nenum AssistantModelSettingsWire {\n' + value + '\n}\n' + probe)
            binary = folder / 'integrity-test'
            subprocess.run(['swiftc', '-module-cache-path', str(folder / 'modules'), str(source), '-o', str(binary)], check=True, capture_output=True, text=True)
            subprocess.run([str(binary)], check=True, capture_output=True, text=True)

    def test_nested_provider_fields_survive_native_edit_and_review_encoding(self):
        parameters = (CORE / 'AssistantModelSettings.swift').read_text()
        parameters = parameters.split('struct ModelSettingsRoute:', 1)[0]
        wire = (CORE / 'AssistantModelSettingsWire.swift').read_text()
        value = wire[wire.index('    indirect enum Value:'):wire.index('    struct Challenge:')]
        probe = r'''
let original = Data(#"{"extra_body":{"thinking_budget":4096,"options":{"enabled":true,"empty":null,"items":["raw",1.25,false,{"mode":"vendor"}]}},"max_output_tokens":1024}"#.utf8)
var parameters = try JSONDecoder().decode(ModelSettingsParameters.self, from: original)
parameters.max_output_tokens = 2048
parameters.dimensions = 1024
let encoded = try JSONEncoder().encode(parameters)
let before = try JSONSerialization.jsonObject(with: original) as! NSDictionary
let after = try JSONSerialization.jsonObject(with: encoded) as! NSDictionary
precondition(before["extra_body"] as? NSDictionary == after["extra_body"] as? NSDictionary && after["extra_body"] != nil, "Native edit discarded provider fields")
let roundtrip = try JSONDecoder().decode(ModelSettingsParameters.self, from: encoded)
precondition(parameters == roundtrip)
precondition(roundtrip.dimensions == 1024)
let providerBytes = Data(#"{"id":"test","display_name":"Test","wire_protocol":"chat_completions","base_url":"https://provider.invalid/v1","egress_proxy":"http://127.0.0.1:18791"}"#.utf8)
var provider = try JSONDecoder().decode(ModelSettingsProvider.self, from: providerBytes)
provider.display_name = "Renamed"
let providerRoundtrip = try JSONDecoder().decode(ModelSettingsProvider.self, from: JSONEncoder().encode(provider))
precondition(providerRoundtrip.egress_proxy == "http://127.0.0.1:18791")
for invalid in ["{broken", "[]", "null", "42"] {
    do {
        try parameters.setExtraBodyJSON(invalid)
        fatalError("Invalid JSON object was accepted")
    } catch {}
    precondition(parameters == roundtrip, "Invalid edit changed the draft")
}
try parameters.setExtraBodyJSON(#"{"thinking_budget":8192,"nested":[null,true,{"mode":"new"}]}"#)
precondition(parameters.extra_body?["thinking_budget"] == .number(8192))
try parameters.setExtraBodyJSON("  ")
precondition(parameters.extra_body == nil)
'''
        with tempfile.TemporaryDirectory(prefix='n16-native-parameters-') as folder:
            folder = pathlib.Path(folder)
            source = folder / 'main.swift'
            source.write_text(parameters + '\nenum AssistantModelSettingsWire {\n' + value + '\n}\n' + probe)
            binary = folder / 'parameters-test'
            subprocess.run(['swiftc', '-module-cache-path', str(folder / 'modules'), str(source), '-o', str(binary)], check=True, capture_output=True, text=True)
            subprocess.run([str(binary)], check=True, capture_output=True, text=True)


if __name__ == '__main__':
    unittest.main()
