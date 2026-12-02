"""Capability-owned learned navigation; suggestions never dispatch device actions."""
import json
import logging
import os
from functools import wraps
from pathlib import Path

from .route_templates import template, validate_bindings


MISMATCHES = {"unexpected_package", "unexpected_element", "missing_element", "unexpected_target",
              "planning_page_changed", "expectation_timeout", "page_unverifiable", "action_failed"}


def _storage(operation):
    @wraps(operation)
    def call(self, *args, **kwargs):
        if self.unavailable:
            return ""
        try:
            return operation(self, *args, **kwargs)
        except OSError as exc:
            logging.warning("ROUTE_STORAGE_UNAVAILABLE %s", type(exc).__name__)
            self.unavailable, self.offered = True, None
            self.candidates.clear()
            return ""
    return call


class RouteSession:
    def __init__(self, data_dir, package, task_type):
        self.path = Path(data_dir) / "routes.json"
        self.package, self.task_type = package, task_type
        self.candidates, self.offered = {}, None
        self.attempted, self.expired = set(), set()
        self.unavailable = False

    def _read(self):
        return json.loads(self.path.read_text()) if self.path.exists() else []

    def _save(self, rows):
        self.path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        temporary = self.path.with_suffix(".tmp")
        with os.fdopen(os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as stream:
            json.dump(rows, stream, ensure_ascii=False)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, self.path)
        descriptor = os.open(self.path.parent, os.O_RDONLY)
        try:
            os.fsync(descriptor)
        finally:
            os.close(descriptor)

    def _key(self, row):
        return row["package"], row["version"], row["task_type"]

    @_storage
    def suggest(self, versions):
        version = versions.get(self.package)
        self.offered = None
        if not version:
            return ""
        self.expired.update(old for old in self.candidates if old != version)
        self.candidates = {old: steps for old, steps in self.candidates.items() if old == version}
        rows, changed = self._read(), False
        for row in rows:
            if row["package"] == self.package and row["version"] != version and row["state"] != "expired":
                row["state"], changed = "expired", True
        if changed:
            self._save(rows)
        key = (self.package, version, self.task_type)
        if key in self.attempted:
            return ""
        route = next((row for row in rows if self._key(row) == key and row["state"] == "active"), None)
        if route is None:
            return ""
        self.offered = route
        return ("Suggested batch learned from a verified task, for this installed App version only. "
                "You decide whether to use it. Fill every ${sN} from the current task and actual page; "
                "equal slots must stay equal. If a binding is unavailable, plan normally. "
                "Use the original invokes and expect checks; no route is automatically executed.\n" +
                json.dumps(route["steps"], ensure_ascii=False))

    def validate(self, calls):
        validate_bindings(calls)

    @_storage
    def record(self, calls, versions, completed, reason):
        version = versions.get(self.package)
        normalized = template(calls, self.package)
        offered, self.offered = self.offered, None
        matched = offered is not None and offered["version"] == version and offered["steps"] == normalized
        if matched:
            self.attempted.add(self._key(offered))
        if reason == "app_version_changed":
            self.expired.add(version)
            self.candidates.pop(version, None)
            rows, changed = self._read(), False
            for row in rows:
                if row["package"] == self.package and row["version"] == version and row["state"] != "expired":
                    row["state"], changed = "expired", True
            if changed:
                self._save(rows)
            return
        if normalized and reason in MISMATCHES | {"checkpoint"} and self.candidates.get(version) == normalized:
            self.candidates.pop(version)
        successful = reason in {"completed", "task_finished"} and completed == len(calls)
        if matched and (reason in MISMATCHES or successful):
            rows = self._read()
            route = next((row for row in rows if self._key(row) == self._key(offered)
                          and row["steps"] == offered["steps"]), None)
            if route is not None:
                route["failures"] = route["failures"] + 1 if reason in MISMATCHES else 0
                if route["failures"] >= 2:
                    route["state"] = "invalid"
                self._save(rows)
        if version and version not in self.expired and completed and reason in {"completed", "task_finished", "checkpoint"}:
            candidate = template(calls[:completed], self.package)
            if candidate and len(candidate) > len(self.candidates.get(version, [])):
                self.candidates[version] = candidate

    @_storage
    def finish(self, receipt):
        if receipt["status"]["state"] != "succeeded" or not any(
                fact["verification"] == "verified" and fact["evidence"].strip() and fact["kind"] not in {"observe", "workspace"}
                for fact in receipt["effects"]):
            self.candidates.clear()
            return
        if not self.candidates:
            return
        rows = self._read()
        for version, steps in self.candidates.items():
            key = self.package, version, self.task_type
            rows = [row for row in rows if self._key(row) != key]
            rows.append(dict(package=self.package, version=version, task_type=self.task_type,
                             steps=steps, state="active", failures=0))
        self._save(rows)
        self.candidates.clear()
