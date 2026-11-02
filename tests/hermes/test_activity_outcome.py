"""Native receipts and process states own completion facts; child JSON remains model output."""
import json
from pathlib import Path

import pytest


def test_main_skill_supplies_short_titles_in_the_owners_language():
    text = (Path(__file__).resolve().parents[2] / "integrations/hermes/personal_aios/skills/personal-aios-main/SKILL.md").read_text()
    assert "goal" in text and "短标题" in text and "主人的语言" in text
    assert "phone_task" in text and "title" in text


@pytest.mark.parametrize("resource_id", [None, "urn:fixture:custom-result"])
def test_custom_result_schema_keeps_its_reference_resource(resource_id):
    from tools.delegation_output_schema import validate_output

    custom = {"type": "object", "$defs": {"number": {"type": "integer"}},
              "properties": {"value": {"$ref": "#/$defs/number"}}, "required": ["value"]}
    if resource_id is not None:
        custom["$id"] = resource_id

    assert validate_output(json.dumps({"value": 1}), custom)[0]
    assert custom.get("$id") == resource_id
