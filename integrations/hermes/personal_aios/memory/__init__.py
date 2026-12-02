import json
from pathlib import Path

from integrations.hermes.personal_aios import PersonalAIOSProvider


class MemoryProvider(PersonalAIOSProvider):
    def get_tool_schemas(self):
        root = Path(__file__).resolve().parents[4] / 'capability/packages'
        names = {
            name for package in ('ts-memory', 'ts-erasure')
            for name in json.loads((root / package / 'plugin.json').read_text())
                ['extensions']['ai.yimi.capability']['tools']
        }
        return [schema for schema in super().get_tool_schemas() if schema['name'] in names]
