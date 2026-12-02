"""Isolated registration smoke test. No official requests or device access."""
import json
from pathlib import Path

root = Path("/package")
manifest = json.loads((root / "plugin.json").read_text())
assert manifest["extensions"]["ai.yimi.capability"]["tools"]["flyai_search"]["effect"] == "observe"
assert json.loads((root / "package.json").read_text())["dependencies"]["@fly-ai/flyai-cli"] == "1.0.16"
