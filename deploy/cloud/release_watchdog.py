#!/usr/bin/env python3
# AI_NATIVE_SPEC
# role: core
# responsibility: Observe a switched release and trigger automated rollback through Compose authority if health gates fail.
# invariants: Validates release IDs strictly, resolves release-owned Compose/env overlays (single-host, workshop-client), and coordinates via release.lock.
# forbidden: Do not switch images outside Compose authority or drop single-host/workshop-client overlays when recreating stacks.
# entry_usage: Executed as the release-watchdog entrypoint or imported by release_compose.py and migrate.py for release/compose file resolution.
"""Observe one release; Compose remains the image-switch authority."""
import copy
import fcntl
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import time

import release_migrations
from watchdog_platform import Platform


def validate_release_id(value):
    if not re.fullmatch(r"[A-Za-z0-9_.-]{1,80}", value):
        raise ValueError("invalid release identity")


def release_files(release):
    """The Compose inputs a release directory owns: its tree, its stage env and its rendered public env."""
    release = Path(release)
    return {"compose": str(release / "deploy/cloud/compose.yaml"), "env_file": str(release / ".release/env"),
            "public_env_file": str(release / "deploy/cloud/.build/production.public.env")}


def compose_files(compose, env_file):
    """Preserve the single-host overlay and provisioned workshop client whenever recreating this stack."""
    configured = single_host = False
    for line in Path(env_file).read_text().splitlines():
        assignment = re.match(r"\s*(?:export\s+)?(PAIOS_BUILDER_URL|PAIOS_DEPLOYMENT)\s*=\s*(.*)$", line)
        if assignment:
            value = shlex.split(assignment[2], comments=True)
            if assignment[1] == "PAIOS_BUILDER_URL":
                configured = bool(value and value[0])
            else:
                single_host = bool(value and value[0] == "single-host")
    files = [str(compose)]
    if single_host:
        files.append(str(Path(compose).parent / 'compose.single-host.yaml'))
    if configured:
        files.append(str(Path(compose).parent / 'compose.workshop-client.yaml'))
    return [part for path in files for part in ('-f', path)]


def validate(record):
    if record["schema"] != 3:
        raise ValueError("invalid release schema")
    validate_release_id(record["release_id"])
    if record["profile"] not in ("production", "staging"):
        raise ValueError("invalid release profile")
    profiles = record.get("profiles")
    if not isinstance(profiles, list) or not profiles or not all(isinstance(p, str) and p for p in profiles):
        raise ValueError("invalid compose profiles")
    owner = record.get("owner")
    if owner is not None and (not isinstance(owner, dict) or not owner.get("principal_id") or not owner.get("device_id")):
        raise ValueError("invalid owner")
    if not re.fullmatch(r"[a-z0-9][a-z0-9_-]*", record["project"]):
        raise ValueError("invalid Compose project")
    for key in ("root", "candidate_release", "previous_release"):
        if not Path(record[key]).is_absolute():
            raise ValueError("release paths must be absolute")
    if record["candidate_release"] == record["previous_release"]:
        raise ValueError("candidate and previous must be distinct releases")
    expected = Path(record["previous_release"]) / ".release" / ("watchdog-" + record["release_id"] + ".compose.json")
    if record["previous_compose"] != str(expected) or not re.fullmatch(r"[a-f0-9]{64}", record["previous_compose_sha256"]):
        raise ValueError("invalid prepared previous Compose model")
    candidate_roles = release_migrations.service_roles(record["candidate_release"])
    previous_roles = release_migrations.service_roles(record["previous_release"])
    previous_compose_services = (json.loads(expected.read_text()).get("services", {}) if expected.is_file() else None)
    suffix = "-staging" if record["profile"] == "staging" else ""
    names, candidate_vars, previous_vars = set(), {}, {}
    for item in record["services"]:
        service = item["service"]
        if service not in candidate_roles:
            raise ValueError("RELEASE_SERVICE_ROLE_INVALID: " + service)
        role = candidate_roles[service]
        if not role.startswith("unit:") or service.endswith("-staging") != (record["profile"] == "staging"):
            raise ValueError("release unit must exclude stateful services and the network namespace")
        if not re.fullmatch(r"PAIOS_[A-Z_]+_IMAGE", item["variable"]):
            raise ValueError("invalid image variable")
        expected_var = release_migrations.image_variable(role.split(":", 1)[1])
        if service in names or item["variable"] != expected_var:
            raise ValueError("inconsistent release service or image variable")
        if not isinstance(item["candidate"], str) or not re.fullmatch(r"sha256:[a-f0-9]{64}", item["candidate"]):
            raise ValueError("record resolved immutable local image IDs")
        if item["previous"] is None:
            if service in previous_roles or (previous_compose_services is not None and service in previous_compose_services):
                raise ValueError("previous image may be null only when service is absent from previous release")
        else:
            if not isinstance(item["previous"], str) or not re.fullmatch(r"sha256:[a-f0-9]{64}", item["previous"]):
                raise ValueError("record resolved immutable local image IDs")
            if service not in previous_roles:
                raise ValueError("RELEASE_SERVICE_ROLE_INVALID: " + service)
            if not previous_roles[service].startswith("unit:"):
                raise ValueError("release unit must exclude stateful services and the network namespace")
            if previous_compose_services is not None and service not in previous_compose_services:
                raise ValueError("previous image declared for service absent from previous Compose model")
        if item["variable"] in candidate_vars and candidate_vars[item["variable"]] != item["candidate"]:
            raise ValueError("inconsistent release service or image variable")
        if item["previous"] is not None:
            if item["variable"] in previous_vars and previous_vars[item["variable"]] != item["previous"]:
                raise ValueError("inconsistent release service or image variable")
            previous_vars[item["variable"]] = item["previous"]
        names.add(service)
        candidate_vars[item["variable"]] = item["candidate"]
    if "gateway" + suffix not in names:
        raise ValueError("release unit must include gateway")
    timing = record["timing"]
    for key in ("poll_seconds", "unhealthy_seconds", "restart_window_seconds", "restart_limit",
                "healthy_seconds", "rollback_timeout_seconds", "probe_timeout_seconds"):
        if not isinstance(timing[key], (int, float)) or not 0 < timing[key] < 86400:
            raise ValueError("invalid watchdog timing")
    if timing["rollback_timeout_seconds"] <= timing["healthy_seconds"]:
        raise ValueError("rollback timeout must include healthy confirmation")
    if not isinstance(timing["restart_limit"], int) or timing["restart_limit"] > 100:
        raise ValueError("restart limit must be a bounded integer")
    return record


def _resolved_current(platform, record):
    resolver = getattr(platform, "current_release", None)
    if callable(resolver):
        return resolver(record)
    link = Path(record["root"]) / "current"
    try:
        return str(link.resolve(strict=True)) if link.is_symlink() else None
    except OSError:
        return None


class Watchdog:
    def __init__(self, platform, clock=time.monotonic, wall_clock=time.time):
        self.platform, self.clock, self.wall_clock = platform, clock, wall_clock
        self.record = None
        self.bad_since = self.good_since = None
        self.restarts, self.last = [], {}

    def tick(self, record, state):
        now, timing = self.clock(), record["timing"]
        if self.record != record:
            self.record = copy.deepcopy(record)
            self.bad_since = self.good_since = None
            self.restarts, self.last = [], {}
        snapshot, healthy = self.platform.observe(record)
        changed = False
        for name, current in snapshot.items():
            prior = self.last.get(name)
            if prior:
                delta = (max(0, current["restarts"] - prior["restarts"])
                         if current["id"] == prior["id"] else 1)
                changed = changed or delta > 0
                self.restarts.extend([now] * min(delta, int(timing["restart_limit"])))
        self.last.update(snapshot)
        self.restarts = [t for t in self.restarts if now - t < timing["restart_window_seconds"]]
        # A manual switch or a newer release must never be overwritten.
        current_release = _resolved_current(self.platform, record)
        expected_candidate = str(Path(record["candidate_release"]).resolve())
        expected_previous = str(Path(record["previous_release"]).resolve())
        if (any(row["image"] not in (item["candidate"], item["previous"])
                for item in record["services"] if (row := snapshot.get(item["service"])))
                or (current_release is not None and current_release not in (expected_candidate, expected_previous))):
            self.bad_since = self.good_since = None
            return "superseded"
        def on_previous(item):
            row = snapshot.get(item["service"])
            if item["previous"] is None:
                return row is None or not row.get("running", True)
            return bool(row and row.get("running", True) and row["image"] == item["previous"])

        images_on_previous = all(on_previous(item) for item in record["services"])
        ambiguous_images = all(item["previous"] == item["candidate"] for item in record["services"])
        pointer_on_previous = (current_release == expected_previous
                               if current_release is not None else not ambiguous_images)
        previous = images_on_previous and pointer_on_previous
        if state:
            if state["record"] != record:
                raise ValueError("release_id reused with different contract")
            if state["phase"] == "notified":
                return "done"
            stable = healthy and previous and not changed
            self.good_since = (now if self.good_since is None else self.good_since) if stable else None
            if self.good_since is not None and now - self.good_since >= timing["healthy_seconds"]:
                if callable(getattr(self.platform, "finish_rollback", None)):
                    self.platform.finish_rollback(record)
                self.platform.notify(record, state)
                state["phase"] = "notified"
                self.platform.save(record, state)
                return "notified"
            wall_now = self.wall_clock()
            if wall_now - state["attempted_at"] >= timing["rollback_timeout_seconds"] and state["phase"] != "failed":
                state["phase"] = "failed"
                self.platform.save(record, state)
                self.platform.event(record, "rollback_unhealthy")
            elif (state["phase"] == "verifying" and (not previous or ambiguous_images) and not healthy
                  and wall_now - state.get("last_attempt_at", state["attempted_at"]) >= max(timing["poll_seconds"], 5)
                  and state.get("attempts", 1) < 3):
                state["attempts"] = state.get("attempts", 1) + 1
                state["last_attempt_at"] = wall_now
                self.platform.save(record, state)
                self.platform.event(record, "rollback_retry", attempt=state["attempts"])
                self.platform.rollback(record)
            return state["phase"]
        if previous:
            self.bad_since = None
            return "previous"
        self.bad_since = (now if self.bad_since is None else self.bad_since) if not healthy else None
        outage = self.bad_since is not None and now - self.bad_since >= timing["unhealthy_seconds"]
        storm = len(self.restarts) >= timing["restart_limit"]
        if not (outage or storm):
            return "observing"
        self.bad_since = None
        wall_now = self.wall_clock()
        state = {"phase": "verifying", "record": record, "attempted_at": wall_now,
                 "last_attempt_at": wall_now, "attempts": 1,
                 "reason": "restart_storm" if storm else "unhealthy_window"}
        # Persist the single attempt BEFORE changing desired state or invoking Compose.
        self.platform.save(record, state)
        self.platform.event(record, "rollback_started", reason=state["reason"])
        self.platform.rollback(record)
        return "verifying"


def main():
    os.umask(0o077)
    root = Path(os.environ.get("PAIOS_WATCHDOG_STATE", "/watchdog"))
    root.mkdir(parents=True, exist_ok=True)
    platform, watchdog = Platform(root), None
    watchdog = Watchdog(platform)
    while True:
        interval = 5
        try:
            with (root / "release.lock").open("a") as lock:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                if (root / "release.json").exists():
                    record = validate(json.loads((root / "release.json").read_text()))
                    if record["profile"] != os.environ["PAIOS_WATCHDOG_PROFILE"]:
                        raise ValueError("release profile does not match watchdog network scope")
                    interval = record["timing"]["poll_seconds"]
                    state_file = root / (record["release_id"] + ".json")
                    state = json.loads(state_file.read_text()) if state_file.exists() else None
                    platform.lock = lock
                    watchdog.tick(record, state)
        except BlockingIOError:
            pass  # The release script owns the switch and its health gate.
        except (OSError, ValueError, KeyError, RuntimeError, subprocess.CalledProcessError) as error:
            print(json.dumps({"event": "watchdog_error", "error": type(error).__name__, "detail": str(error)}), flush=True)
            watchdog = Watchdog(platform)
        time.sleep(interval)


if __name__ == "__main__":
    main()
