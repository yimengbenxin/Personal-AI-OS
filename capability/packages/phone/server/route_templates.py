"""Storage eligibility and text-free route templates; never input authorization."""
import math
import re


_ACTIONS = {
    "click": {"index": "int"}, "click_at": {"x": "number", "y": "number"},
    "click_area": {"x1": "number", "y1": "number", "x2": "number", "y2": "number"},
    "long_press": {"index": "int"}, "long_press_at": {"x": "number", "y": "number"},
    "type": {"text": "text", "index": "optional_index", "clear": "bool"},
    "type_text": {"text": "text", "clear": "bool"},
    "system_button": {"button": "button"},
    "swipe": {"coordinate": "point", "coordinate2": "point", "duration": "number"},
}
_DEFAULTS = {"type": {"index": None, "clear": False},
             "type_text": {"clear": False}, "swipe": {"duration": 1.0}}
_PAGE_KEYS = {"package", "exact", "present", "gone", "reject", "stable", "changed", "indexed", "bounds"}


def _invoke(call):
    return call if isinstance(call, dict) else {
        "name": call.name, "parameters": call.parameters, "error": getattr(call, "error", None)}


def template(calls, package):
    """Preserve navigation structure, replacing every free-text value by an opaque slot."""
    slots = {}

    def slot(value):
        if not isinstance(value, str):
            raise ValueError("route text must be a string")
        if value not in slots:
            slots[value] = "${s" + str(len(slots)) + "}"
        return slots[value]

    def parameter(value, kind):
        if kind == "text":
            return slot(value)
        if kind in {"int", "optional_index"} and type(value) is int:
            return value
        if kind == "bool" and type(value) is bool:
            return value
        if kind == "number" and type(value) in (int, float) and math.isfinite(value):
            return value
        if kind == "point" and isinstance(value, (list, tuple)) and len(value) == 2:
            return [parameter(part, "int") for part in value]
        if kind == "button" and value in ("back", "home", "enter"):
            return value
        raise ValueError("route parameter is not structural")

    def page(source):
        if source.keys() - _PAGE_KEYS or source["package"] != package or not source["exact"]:
            raise ValueError("route requires known pages in the actual app")
        result = {"package": package}
        for key in ("exact", "present", "gone", "reject"):
            values = source.get(key, ())
            if not isinstance(values, (list, tuple)):
                raise ValueError("route page text must be a sequence")
            result[key] = [slot(value) for value in values]
        for key, default in (("stable", True), ("changed", False)):
            result[key] = parameter(source.get(key, default), "bool")
        for key in ("indexed", "bounds"):
            values = source.get(key, {})
            result[key] = {}
            for index, value in sorted(values.items(), key=lambda item: int(item[0])):
                if not re.fullmatch(r"-?\d+", str(index)):
                    raise ValueError("route index must be numeric")
                if key == "bounds" and not re.fullmatch(r"-?\d+,-?\d+,-?\d+,-?\d+", value):
                    raise ValueError("route bounds must be geometry")
                result[key][str(int(index))] = slot(value) if key == "indexed" else value
        return result

    result = []
    try:
        if not 1 <= len(calls) <= 20:
            return None
        for item in calls:
            call = _invoke(item)
            name, values = call["name"], call["parameters"]
            if call.get("error") or name not in _ACTIONS or values.keys() - (_ACTIONS[name].keys() | {"expect"}):
                return None
            values = {**_DEFAULTS.get(name, {}), **values}
            expected = values["expect"]
            if expected.keys() != {"before", "after"}:
                return None
            parameters = {key: parameter(values[key], kind) for key, kind in _ACTIONS[name].items()
                          if kind != "optional_index" or values[key] is not None}
            parameters["expect"] = {key: page(expected[key]) for key in ("before", "after")}
            result.append({"name": name, "parameters": parameters})
    except (KeyError, TypeError, ValueError):
        return None
    return result


def validate_bindings(calls):
    """An unfilled suggestion is never input; model-selected calls must contain current values."""
    def check(value):
        if isinstance(value, str) and re.search(r"\$\{s\d+\}", value):
            raise ValueError("ROUTE_SLOT_UNBOUND")
        if isinstance(value, dict):
            for key, item in value.items():
                check(key)
                check(item)
        elif isinstance(value, (list, tuple)):
            for item in value:
                check(item)
    for call in calls:
        invoke = _invoke(call)
        check(invoke["name"])
        check(invoke["parameters"])
