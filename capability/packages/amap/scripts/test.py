"""Isolated registration smoke test. No real key or network required."""
import json
from pathlib import Path

manifest = json.loads((Path("/package") / "plugin.json").read_text())
tools = manifest["extensions"]["ai.yimi.capability"]["tools"]
assert tools["amap_query"]["effect"] == "observe"
assert tools["amap_personal_map"]["effect"] == "owner_data"
