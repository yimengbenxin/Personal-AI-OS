"""Release decisions with a fake Docker boundary and clock; no daemon or host writes."""
import base64
import copy
import contextlib
import io
import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import MagicMock, patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "deploy/cloud"))
import release_compose
import release_watchdog as watchdog
from watchdog_platform import Platform
import watchdog_platform


def write_roles(release_dir, roles=None, extra=None):
    contract = {"service_roles": roles if roles is not None else
                json.loads((ROOT / "deploy/cloud/release-contract.json").read_text())["service_roles"]}
    if extra:
        contract.update(extra)
    cloud = Path(release_dir) / "deploy/cloud"
    cloud.mkdir(parents=True, exist_ok=True)
    (cloud / "release-contract.json").write_text(json.dumps(contract))


def write_previous_compose(record_obj, services=None):
    path = Path(record_obj["previous_compose"])
    path.parent.mkdir(parents=True, exist_ok=True)
    if services is None:
        services = {item["service"]: {"image": item["previous"]}
                    for item in record_obj["services"] if item["previous"] is not None}
    path.write_text(json.dumps({"services": services}))


def record():
    return {"schema": 3, "release_id": "drill-1", "project": "paios", "profile": "production", "profiles": ["production"],
            "root": "/srv/paios", "candidate_release": "/srv/paios/releases/cand", "previous_release": "/srv/paios/releases/prev",
            "previous_compose": "/srv/paios/releases/prev/.release/watchdog-drill-1.compose.json", "previous_compose_sha256": "0" * 64,
            "owner": {"principal_id": "owner", "device_id": "phone"},
            "services": [{"service": "gateway", "variable": "PAIOS_GATEWAY_IMAGE", "candidate": "sha256:" + "a" * 64, "previous": "sha256:" + "b" * 64}],
            "timing": {"poll_seconds": 1, "unhealthy_seconds": 10, "restart_window_seconds": 20, "restart_limit": 3,
                       "healthy_seconds": 3, "rollback_timeout_seconds": 30, "probe_timeout_seconds": 1}}


class FakeDocker:
    def __init__(self):
        self.rows = {"gateway": {"id": "candidate", "image": record()["services"][0]["candidate"], "restarts": 0}}
        self.healthy, self.state, self.rollbacks, self.notices, self.events = True, None, [], [], []
        self.fail_notice = False

    def observe(self, _):
        return copy.deepcopy(self.rows), self.healthy

    def save(self, _, state):
        self.state = copy.deepcopy(state)

    def event(self, _, kind, **fields):
        self.events.append(kind)

    def rollback(self, release):
        assert self.state["phase"] == "verifying"
        self.rollbacks.append(copy.deepcopy(release))

    def notify(self, release, _):
        if self.fail_notice:
            raise OSError("gateway notification unavailable")
        self.notices.append(release["release_id"])


class Decisions(unittest.TestCase):
    def setUp(self):
        self.docker, self.time, self.release = FakeDocker(), 0, record()
        self.watch = self.new_watch()

    def new_watch(self):
        return watchdog.Watchdog(self.docker, lambda: self.time, lambda: self.time)

    def tick(self, seconds=0):
        self.time += seconds
        return self.watch.tick(self.release, copy.deepcopy(self.docker.state))

    def trigger_failure(self):
        self.docker.healthy = False
        self.tick()
        self.tick(10)

    def test_continuous_unhealthy_window_resets_on_healthy(self):
        self.docker.healthy = False
        self.tick()
        self.tick(9)
        self.assertEqual(self.docker.rollbacks, [])
        self.docker.healthy = True
        self.tick()
        self.docker.healthy = False
        self.tick()
        self.tick(9)
        self.assertEqual(self.docker.rollbacks, [])
        self.tick(1)
        self.assertEqual(len(self.docker.rollbacks), 1)

    def test_once_per_release_survives_watchdog_restart_and_failure(self):
        self.trigger_failure()
        self.watch = self.new_watch()
        self.tick(31)
        self.tick(100)
        self.assertEqual(len(self.docker.rollbacks), 1)
        self.assertEqual(self.docker.state["phase"], "failed")
        self.assertEqual(self.docker.events.count("rollback_unhealthy"), 1)
        self.assertEqual(self.docker.notices, [])

    def test_verifying_retries_incomplete_rollback_within_window_up_to_three_attempts(self):
        self.trigger_failure()
        self.assertEqual(len(self.docker.rollbacks), 1)
        self.watch = self.new_watch()
        self.tick(4)  # Under 5s cooldown -> no retry yet.
        self.assertEqual(len(self.docker.rollbacks), 1)
        self.tick(1)  # t=15 -> attempt 2
        self.assertEqual(len(self.docker.rollbacks), 2)
        self.tick(5)  # t=20 -> attempt 3
        self.assertEqual(len(self.docker.rollbacks), 3)
        self.tick(5)  # t=25 -> capped at 3 attempts
        self.assertEqual(len(self.docker.rollbacks), 3)
        self.assertEqual(self.docker.events.count("rollback_retry"), 2)

    def test_never_roll_forward_or_overwrite_a_manual_release(self):
        self.docker.rows["gateway"]["image"] = self.release["services"][0]["previous"]
        self.trigger_failure()
        self.assertEqual(self.docker.rollbacks, [])
        self.docker.rows["gateway"]["image"] = "sha256:" + "c" * 64
        self.tick(100)
        self.assertEqual(self.docker.rollbacks, [])

    def test_waits_for_actual_previous_image_and_stable_health_then_notifies_once(self):
        self.trigger_failure()
        self.docker.healthy = True
        self.tick(3)  # Healthy candidate is not proof of rollback.
        self.assertEqual(self.docker.notices, [])
        self.docker.rows["gateway"].update(id="previous", image=self.release["services"][0]["previous"])
        self.tick()
        self.tick(1)
        self.tick(2)
        self.assertEqual(self.docker.notices, [])
        self.tick(1)
        self.assertEqual(self.docker.notices, ["drill-1"])
        self.watch = self.new_watch()
        self.tick(100)
        self.assertEqual(len(self.docker.rollbacks), 1)
        self.assertEqual(len(self.docker.notices), 1)

    def test_restart_storm_even_when_health_briefly_recovers(self):
        self.tick()
        for _ in range(3):
            self.docker.rows["gateway"]["restarts"] += 1
            self.tick(2)
        self.assertEqual(self.docker.state["reason"], "restart_storm")
        self.assertEqual(len(self.docker.rollbacks), 1)

    def test_old_restarts_expire_and_new_release_has_its_own_attempt(self):
        self.tick()
        for _ in range(3):
            self.docker.rows["gateway"]["restarts"] += 1
            self.tick(21)
        self.assertEqual(self.docker.rollbacks, [])
        self.trigger_failure()
        self.docker.state = None  # A distinct durable state file for the next release.
        self.release["release_id"] = "drill-2"
        self.trigger_failure()
        self.assertEqual(len(self.docker.rollbacks), 2)

    def test_notification_failure_does_not_repeat_rollback(self):
        self.trigger_failure()
        self.watch = self.new_watch()
        self.docker.rows["gateway"]["image"] = self.release["services"][0]["previous"]
        self.docker.healthy, self.docker.fail_notice = True, True
        self.tick()
        with self.assertRaises(OSError):
            self.tick(3)
        self.docker.fail_notice = False
        self.tick()
        self.assertEqual(len(self.docker.rollbacks), 1)
        self.assertEqual(len(self.docker.notices), 1)

    def test_release_identity_cannot_be_reused(self):
        self.trigger_failure()
        self.release["services"][0]["previous"] = "sha256:" + "c" * 64
        with self.assertRaises(ValueError):
            self.tick()

    def test_contract_rejects_mutable_tags_and_stateful_unit(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            cand, prev = root / "releases/cand", root / "releases/prev"
            for directory in (cand, prev):
                write_roles(directory)
            rel = {**self.release, "root": str(root), "candidate_release": str(cand), "previous_release": str(prev),
                   "previous_compose": str(prev / ".release/watchdog-drill-1.compose.json")}
            watchdog.validate(rel)
            for key, value in (("previous", "image:latest"), ("service", "postgres"), ("service", "undeclared-service")):
                invalid = copy.deepcopy(rel)
                invalid["services"][0][key] = value
                with self.assertRaises(ValueError):
                    watchdog.validate(invalid)
            for key, value in (("previous_release", str(cand)), ("root", "relative"), ("schema", 2),
                               ("previous_compose", str(cand / ".release/watchdog-drill-1.compose.json")),
                               ("previous_compose_sha256", "not-a-digest")):
                with self.assertRaises(ValueError):
                    watchdog.validate({**rel, key: value})


class ComposeSwitch(unittest.TestCase):
    def test_unchanged_front_receipt_ignores_backups_from_a_previous_attempt(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            for name in ("cand", "prev"):
                state = root / "releases" / name / ".release"
                state.mkdir(parents=True)
                (state / "env").write_text("")
                write_roles(root / "releases" / name)
            state = root / "releases/cand/.release"
            (state / "front-before.conf").write_text("stale front backup")
            (state / "front-before.js").write_text("stale guard backup")
            (state / "front.json").write_text(json.dumps({"changed": False}))
            os.symlink("releases/cand", root / "current")
            os.symlink("releases/prev", root / "previous")
            release = {**record(), "root": str(root), "candidate_release": str(root / "releases/cand"),
                       "previous_release": str(root / "releases/prev"),
                       "previous_compose": str(root / "releases/prev/.release/watchdog-drill-1.compose.json")}
            write_previous_compose(release)
            (root / 'release.json').write_text(json.dumps(release))
            platform = Platform(root)
            with (root / "release.lock").open("a") as lock, patch.object(watchdog_platform, "engine") as engine, \
                    patch.object(release_compose, "image_id", side_effect=lambda ref: ref), \
                    patch.object(watchdog_platform.subprocess, "run"), \
                    patch("os.execvpe") as execute:
                platform.lock = lock
                platform.rollback(release)
            engine.assert_not_called()
            execute.assert_called_once()
            self.assertEqual((root / "current").resolve(), (root / "releases/prev").resolve())
            (state / "front.json").write_text(json.dumps({"changed": True, "container": "front-instance"}))
            (state / "front-before.conf").unlink()
            mounts = [{"Destination": "/etc/nginx/conf.d/default.conf", "Source": str(root / "front.conf")},
                      {"Destination": "/etc/paios-roaming/paios_roaming_guard.js", "Source": str(root / "front.js")}]
            # An old changed receipt lacks mount/attempt bindings and cannot authorize replaying a detached backup.
            with patch.object(watchdog_platform, "engine", return_value={"Mounts": mounts}), \
                    patch("os.execvpe") as execute, self.assertRaisesRegex(ValueError, "FRONT_RECOVERY_RECORD_REQUIRED"):
                platform.rollback(release)
            execute.assert_not_called()

    def test_automatic_rollback_restores_reviewed_front_before_switching_images(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            candidate, previous = root / "releases/cand", root / "releases/prev"
            for directory in (candidate, previous):
                (directory / ".release").mkdir(parents=True)
                (directory / ".release/env").write_text("")
                write_roles(directory)
            os.symlink("releases/cand", root / "current")
            os.symlink("releases/prev", root / "previous")
            config, guard = root / "front.conf", root / "front.js"
            config.write_text("candidate front")
            guard.write_text("candidate guard")
            state = candidate / ".release"
            release = {**record(), "root": str(root), "candidate_release": str(candidate), "previous_release": str(previous),
                       "previous_compose": str(previous / ".release/watchdog-drill-1.compose.json")}
            write_previous_compose(release)
            (root / 'release.json').write_text(json.dumps(release))
            mounts = [{"Destination": "/etc/nginx/conf.d/default.conf", "Source": str(config)},
                      {"Destination": "/etc/paios-roaming/paios_roaming_guard.js", "Source": str(guard)}]
            (state / "front.json").write_text(json.dumps({
                "schema": watchdog_platform.FRONT_SCHEMA, "attempt": release["release_id"],
                "candidate_release": str(candidate.resolve()), "changed": True, "container": "front-instance",
                "mount_sources": {mount["Destination"]: str(Path(mount["Source"]).resolve()) for mount in mounts},
                "sha256": "c" * 64, "reviewed_sha256": "c" * 64, "state": "committed",
                "preimage": {key: base64.b64encode(data).decode("ascii") for key, data in
                             zip(watchdog_platform.FRONT_MOUNTS, (b"previous front", b"previous guard"))}}))
            commands = []
            def docker(path, payload=None):
                commands.append((path, payload))
                if path == "/containers/front-instance/json":
                    return {"Id": "front-instance", "Mounts": mounts}
                self.assertEqual(config.read_text(), "previous front")
                self.assertEqual(guard.read_text(), "previous guard")
                if path == "/containers/front-instance/exec":
                    return {"Id": "nginx-exec"}
                if path.endswith("/json"):
                    return {"ExitCode": 0}
            def compose(*args):
                self.assertEqual(config.read_text(), "previous front")
                self.assertEqual(guard.read_text(), "previous guard")
                self.assertEqual((root / "current").resolve(), previous.resolve())
            platform = Platform(root)
            with (root / "release.lock").open("a") as lock, patch.object(watchdog_platform, "engine", side_effect=docker), \
                    patch.object(release_compose, "image_id", side_effect=lambda ref: ref), \
                    patch.object(watchdog_platform.subprocess, "run"), \
                    patch("os.execvpe", side_effect=compose):
                platform.lock = lock
                platform.rollback(release)
            self.assertEqual(commands, [("/containers/front-instance/json", None),
                ("/containers/front-instance/exec", {"Cmd": ["nginx", "-t", "-q"]}),
                ("/exec/nginx-exec/start", {"Detach": False, "Tty": False}), ("/exec/nginx-exec/json", None),
                ("/containers/front-instance/exec", {"Cmd": ["nginx", "-s", "reload"]}),
                ("/exec/nginx-exec/start", {"Detach": False, "Tty": False}), ("/exec/nginx-exec/json", None)])

    def test_previous_container_with_starting_health_is_not_ready(self):
        with tempfile.TemporaryDirectory() as temporary:
            platform = Platform(Path(temporary))
            response = MagicMock()
            response.__enter__.return_value.status = 200
            for health, expected in (({"Status": "starting"}, False), ({"Status": "unhealthy"}, False), ({"Status": "healthy"}, True), (None, True)):
                state = {"Running": True, **({"Health": health} if health else {})}
                inspection = {"Id": "container", "Image": record()["services"][0]["previous"], "RestartCount": 0, "State": state}
                listing = [{"Id": "container", "Labels": {"com.docker.compose.service": "gateway"}}]
                with patch.object(platform, "engine", side_effect=[listing, inspection]), patch.object(platform.http, "open", return_value=response):
                    self.assertEqual(platform.observe(record())[1], expected)

    def test_release_script_captures_running_image_before_switch_then_arms_atomically(self):
        spec = importlib.util.spec_from_file_location("producer", ROOT / "deploy/cloud/watchdog-record.py")
        producer = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(producer)
        previous = os.umask(0o077)
        os.umask(previous)
        self.addCleanup(os.umask, previous)
        for names in (("gateway",), ("gateway", "hermes", "workshop", "workshop-link")):
            variables = dict(zip(names, ("PAIOS_GATEWAY_IMAGE", "PAIOS_HERMES_IMAGE", "PAIOS_WORKSHOP_IMAGE", "PAIOS_WORKSHOP_IMAGE")))
            candidate = dict(zip(names, ("sha256:" + c * 64 for c in "acdd")))
            prior = dict(zip(names, ("sha256:" + c * 64 for c in "beff")))
            switched, previous_pin, calls, previous_text = False, prior["gateway"], [], []
            broken_link_control = False
            def docker(command, **options):
                if command[1] == "compose":
                    self.assertTrue(any(item.endswith("/compose.workshop-client.yaml") for item in command))
                    self.assertEqual(command[-3:], ["config", "--format", "json"])
                    env_file = command[command.index("--env-file") + 1]
                    is_previous = "/prev/" in env_file
                    images = {**prior, "gateway": previous_pin} if is_previous else candidate
                    model = {"services": {name: {"image": options["env"].get(variables[name], images[name])} for name in names},
                             "volumes": {"owner": {"name": "paios_owner"}}}
                    if broken_link_control:
                        model["services"]["workshop-link"]["image"] = images["workshop-link"]
                    model["services"].update(front={"image": "front"}, postgres={"image": "postgres"})
                    model["services"]["gateway"].update(network_mode="service:front", depends_on={"postgres": {"condition": "service_healthy"}},
                        volumes=[{"type": "volume", "source": "owner", "target": "/data"}],
                        environment={"LITERAL": "$$dollar", "PAIOS_BUILDER_URL": "https://builder.invalid"})
                    raw = json.dumps(model, indent=1) + "\n"
                    calls.append((env_file, options["env"]))
                    if is_previous: previous_text.append(raw)
                    return raw
                if command[1] == "ps":
                    return "running-" + command[-1].rsplit("=", 1)[1] + "\n"
                if command[1] == "image":
                    return json.dumps([{"Id": command[-1]}])
                if command[1] == "container":
                    return json.dumps([{"Image": (candidate if switched else prior)[command[-1].removeprefix("running-")]}])
                raise AssertionError(command)
            with tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                timing = root / "timing.json"
                timing.write_text(json.dumps(record()["timing"]))
                for name in ("cand", "prev"):
                    state = root / "releases" / name / ".release"
                    state.mkdir(parents=True)
                    (state / "env").write_text("PAIOS_BUILDER_URL=https://builder.invalid\n")
                    write_roles(root / "releases" / name)
                with (root / "release.lock").open("a") as lock:
                    args = ["producer", "--lock-fd", str(lock.fileno()), "--state-dir", str(root), "--release-id", "drill-1",
                            "--project", "paios", "--profile", "production", "--root", str(root),
                            "--candidate-release", str(root / "releases/cand"), "--previous-release", str(root / "releases/prev"),
                            "--timing", str(timing), "--principal-id", "owner", "--device-id", "phone",
                            "--compose-profile", "production"]
                    with patch("subprocess.check_output", side_effect=docker), contextlib.redirect_stdout(io.StringIO()):
                        with patch.object(sys, "argv", args + ["--mode", "prepare"]):
                            previous_pin = "sha256:" + "9" * 64
                            with self.assertRaises(ValueError): producer.main()
                            previous_pin = prior["gateway"]
                            if "workshop-link" in names:
                                broken_link_control = True
                                with self.assertRaisesRegex(ValueError, "variable does not control"): producer.main()
                                broken_link_control = False
                            calls.clear(); previous_text.clear()
                            producer.main()
                        self.assertEqual(len(calls), 2 + len(set(variables.values())))
                        self.assertFalse((root / "release.json").exists())
                        pending = json.loads((root / "pending-drill-1.json").read_text())
                        model_file = Path(pending["previous_compose"])
                        original = model_file.read_text()
                        self.assertEqual(original, previous_text[0])  # Keep Compose's dependency graph and dollar escaping verbatim.
                        self.assertEqual(model_file.stat().st_mode & 0o777, 0o600)
                        with patch.object(sys, "argv", args + ["--mode", "arm"]):
                            model_file.write_text(original + " ")
                            with self.assertRaisesRegex(ValueError, "Compose model changed"): producer.main()
                            model_file.unlink()
                            with self.assertRaises(FileNotFoundError): producer.main()
                            model_file.write_text(original)
                            with self.assertRaisesRegex(ValueError, "running candidate"): producer.main()
                            switched = True
                            producer.main()
                            with self.assertRaises(ValueError): producer.main()
                        self.assertEqual(len(calls), 2 + len(set(variables.values())))  # Arm never re-renders.
                    saved = json.loads((root / "release.json").read_text())
                    self.assertEqual(saved, pending)
                    self.assertEqual([item["service"] for item in saved["services"]], list(names))
                    self.assertEqual([(item["candidate"], item["previous"]) for item in saved["services"]], [(candidate[n], prior[n]) for n in names])

    def test_rollback_swaps_pointers_and_executes_the_previous_release_without_python_resident(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            for name in ("cand", "prev"):
                (root / "releases" / name / ".release").mkdir(parents=True)
                (root / "releases" / name / ".release/env").write_text("PAIOS_BUILDER_URL=https://builder.invalid\n")
                write_roles(root / "releases" / name)
            os.symlink("releases/cand", root / "current")
            os.symlink("releases/prev", root / "previous")
            release = {**record(), "root": str(root), "candidate_release": str(root / "releases/cand"),
                       "previous_release": str(root / "releases/prev"),
                       "previous_compose": str(root / "releases/prev/.release/watchdog-drill-1.compose.json")}
            names = ("gateway", "hermes", "workshop", "workshop-link")
            release["services"] = [{**release["services"][0], "service": name} for name in names]
            write_previous_compose(release)
            (root / 'release.json').write_text(json.dumps(release))
            platform = Platform(root)
            go_environment = {"GOMEMLIMIT": "4MiB", "GOGC": "10", "GOMAXPROCS": "1", "COMPOSE_PARALLEL_LIMIT": "1"}
            with (root / "release.lock").open("a") as lock, patch("os.execvpe") as execute, \
                    patch.object(release_compose, "image_id", side_effect=lambda ref: ref), \
                    patch.object(watchdog_platform.subprocess, "run"), \
                    patch.dict(os.environ, {**go_environment, "PAIOS_GATEWAY_IMAGE": "stale", "PAIOS_GATEWAY_PORT": "8787"}):
                platform.lock = lock
                platform.rollback(release)
                command = execute.call_args.args[1]
                self.assertEqual((root / "current").resolve(), (root / "releases/prev").resolve())
                self.assertEqual((root / "previous").resolve(), (root / "releases/cand").resolve())
                self.assertIn(str(root / "releases/prev/.release/env"), command)
                self.assertEqual(command[command.index("--project-directory") + 1], str(root / "releases/prev/deploy/cloud"))
                self.assertEqual(command[command.index("-f") + 1], release["previous_compose"])
                self.assertEqual(command.count("-f"), 1)
                self.assertIn(str(root / "releases/prev/deploy/cloud/.build/production.public.env"), command)
                self.assertEqual(command[command.index("up"):], ["up", "-d", "--no-deps", "--no-build", "--pull", "never", *names])
                self.assertEqual(command[command.index("-p") + 1], release["project"])
                self.assertTrue(os.get_inheritable(lock.fileno()))
                self.assertFalse(any(key.startswith("PAIOS_") for key in execute.call_args.args[2]))
                self.assertEqual({key: execute.call_args.args[2][key] for key in go_environment}, go_environment)

    def test_watchdog_record_accepts_previous_null_and_rollback_stops_candidate_only_units_first(self):
        spec = importlib.util.spec_from_file_location("producer", ROOT / "deploy/cloud/watchdog-record.py")
        producer = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(producer)
        prev_roles = {"gateway": "unit:gateway", "hermes": "unit:hermes", "workshop": "unit:workshop",
                      "workshop-link": "unit:workshop", "front": "steady", "postgres": "steady"}
        cand_roles = {**prev_roles, "workshop-builder": "unit:hermes", "builder-sandbox": "unit:workshop",
                      "builder-sandbox-link": "unit:workshop", "extra-worker": "unit:workshop"}
        cand_images = {"PAIOS_GATEWAY_IMAGE": "sha256:" + "a" * 64, "PAIOS_HERMES_IMAGE": "sha256:" + "c" * 64,
                       "PAIOS_WORKSHOP_IMAGE": "sha256:" + "d" * 64}
        prev_images = {"PAIOS_GATEWAY_IMAGE": "sha256:" + "b" * 64, "PAIOS_HERMES_IMAGE": "sha256:" + "e" * 64,
                       "PAIOS_WORKSHOP_IMAGE": "sha256:" + "f" * 64}
        def var_for(roles, svc):
            return "PAIOS_" + roles[svc].split(":", 1)[1].upper() + "_IMAGE"
        def docker(command, **options):
            if command[1] == "compose":
                is_prev = "/prev/" in command[command.index("--env-file") + 1]
                roles = prev_roles if is_prev else cand_roles
                imgs = prev_images if is_prev else cand_images
                services = {name: {"image": options["env"].get(var_for(roles, name), imgs[var_for(roles, name)])
                                   if role.startswith("unit:") else name}
                            for name, role in roles.items()}
                return json.dumps({"services": services}) + "\n"
            if command[1] == "ps":
                return "running-" + command[-1].rsplit("=", 1)[1] + "\n"
            if command[1] == "image":
                return json.dumps([{"Id": command[-1]}])
            if command[1] == "container":
                svc = command[-1].removeprefix("running-")
                return json.dumps([{"Image": prev_images[var_for(prev_roles, svc)]}])
            raise AssertionError(command)
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            timing = root / "timing.json"
            timing.write_text(json.dumps(record()["timing"]))
            cand, prev = root / "releases/cand", root / "releases/prev"
            for directory, roles in ((cand, cand_roles), (prev, prev_roles)):
                (directory / ".release").mkdir(parents=True)
                (directory / ".release/env").write_text("")
                write_roles(directory, roles=roles)
            os.symlink("releases/cand", root / "current")
            os.symlink("releases/prev", root / "previous")
            with (root / "release.lock").open("a") as lock:
                args = ["producer", "--lock-fd", str(lock.fileno()), "--state-dir", str(root), "--release-id", "r2-1",
                        "--project", "paios", "--profile", "production", "--root", str(root),
                        "--candidate-release", str(cand), "--previous-release", str(prev),
                        "--timing", str(timing), "--principal-id", "owner", "--device-id", "phone",
                        "--compose-profile", "production", "--mode", "prepare"]
                with patch("subprocess.check_output", side_effect=docker), patch.object(sys, "argv", args):
                    producer.main()
            pending = json.loads((root / "pending-r2-1.json").read_text())
            self.assertEqual(pending["schema"], 3)
            by_svc = {item["service"]: item for item in pending["services"]}
            self.assertEqual(set(by_svc), {k for k, v in cand_roles.items() if v.startswith("unit:")})
            for new_svc in ("workshop-builder", "builder-sandbox", "builder-sandbox-link", "extra-worker"):
                self.assertIsNone(by_svc[new_svc]["previous"])
            # Reject previous=null for a service that existed in the previous release.
            invalid = copy.deepcopy(pending)
            next(item for item in invalid["services"] if item["service"] == "gateway")["previous"] = None
            with self.assertRaisesRegex(ValueError, "absent from previous"):
                watchdog.validate(invalid)
            (root / "release.json").write_text(json.dumps(pending))
            events, platform = [], Platform(root)
            real_move_pair = watchdog_platform.move_pair
            def run_cmd(command, **options):
                events.append(command)
                return MagicMock(stdout="")
            def move_spy(*args, **kwargs):
                events.append(["move_pair"])
                return real_move_pair(*args, **kwargs)
            def exec_cmd(exe, command, env):
                events.append(command)
            with (root / "release.lock").open("a") as lock, \
                    patch.object(release_compose, "image_id", side_effect=lambda ref: ref), \
                    patch.object(watchdog_platform, "move_pair", side_effect=move_spy), \
                    patch.object(watchdog_platform.subprocess, "run", side_effect=run_cmd), \
                    patch("os.execvpe", side_effect=exec_cmd):
                platform.lock = lock
                platform.rollback(pending)
            stop_cmd = next(cmd for cmd in events if "stop" in cmd)
            rm_cmd = next(cmd for cmd in events if "rm" in cmd)
            up_cmd = next(cmd for cmd in events if "up" in cmd)
            self.assertLess(events.index(stop_cmd), events.index(["move_pair"]))
            self.assertLess(events.index(["move_pair"]), events.index(rm_cmd))
            self.assertLess(events.index(rm_cmd), events.index(up_cmd))
            self.assertIn(str(cand / ".release/env"), rm_cmd)
            self.assertEqual(rm_cmd[rm_cmd.index("rm"):],
                             ["rm", "-f", "builder-sandbox", "builder-sandbox-link", "extra-worker", "workshop-builder"])
            for new_svc in ("workshop-builder", "builder-sandbox", "builder-sandbox-link", "extra-worker"):
                self.assertIn(new_svc, stop_cmd)
                self.assertNotIn(new_svc, up_cmd)
            self.assertEqual(set(up_cmd[up_cmd.index("never") + 1:]), {"gateway", "hermes", "workshop", "workshop-link"})
            # Stopped previous=null containers count as healthy on previous so rollback confirms and notifies.
            listing = [{"Id": "c-" + item["service"], "Labels": {"com.docker.compose.service": item["service"]}}
                       for item in pending["services"]]
            def inspect_row(path):
                if path.startswith("/containers/json"):
                    return listing
                svc = path.split("/")[2].removeprefix("c-")
                item = by_svc[svc]
                return {"Id": "c-" + svc, "Image": item["previous"] or item["candidate"], "RestartCount": 0,
                        "State": {"Running": item["previous"] is not None, "Health": {"Status": "healthy"}}}
            response = MagicMock()
            response.__enter__.return_value.status = 200
            with patch.object(platform, "engine", side_effect=inspect_row), patch.object(platform.http, "open", return_value=response):
                snapshot, healthy = platform.observe(pending)
            self.assertTrue(healthy)
            fake = FakeDocker()
            fake.rows, fake.healthy = snapshot, healthy
            fake.state = {"phase": "verifying", "record": pending, "attempted_at": 0, "reason": "unhealthy_window"}
            now = [0]
            watch = watchdog.Watchdog(fake, lambda: now[0], lambda: now[0])
            self.assertEqual(watch.tick(pending, copy.deepcopy(fake.state)), "verifying")
            now[0] = 3
            self.assertEqual(watch.tick(pending, copy.deepcopy(fake.state)), "notified")
            self.assertEqual(fake.notices, ["r2-1"])

    def test_watchdog_rollback_with_missing_image_changes_nothing(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            cand, prev = root / "releases/cand", root / "releases/prev"
            for directory in (cand, prev):
                (directory / ".release").mkdir(parents=True)
                (directory / ".release/env").write_text("")
                write_roles(directory)
            os.symlink("releases/cand", root / "current")
            os.symlink("releases/prev", root / "previous")
            rel = {**record(), "root": str(root), "candidate_release": str(cand), "previous_release": str(prev),
                   "previous_compose": str(prev / ".release/watchdog-drill-1.compose.json")}
            write_previous_compose(rel)
            (root / "release.json").write_text(json.dumps(rel))
            platform = Platform(root)
            with (root / "release.lock").open("a") as lock, \
                    patch.object(release_compose, "image_id", return_value=None), \
                    patch.object(watchdog_platform.subprocess, "run") as run_cmd, \
                    patch("os.execvpe") as execute:
                platform.lock = lock
                with self.assertRaisesRegex(ValueError, r"^ROLLBACK_IMAGE_NOT_LOADED: gateway$"):
                    platform.rollback(rel)
            run_cmd.assert_not_called()
            execute.assert_not_called()
            self.assertEqual((root / "current").resolve(), cand)
            self.assertEqual((root / "previous").resolve(), prev)

    def test_compose_files_and_single_host_watchdog_without_owner(self):
        spec = importlib.util.spec_from_file_location("producer", ROOT / "deploy/cloud/watchdog-record.py")
        producer = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(producer)
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            compose = root / "deploy/cloud/compose.yaml"
            beijing_env = root / "beijing.env"
            beijing_env.write_text("PAIOS_PROJECT=paios\n")
            self.assertEqual(watchdog.compose_files(compose, beijing_env), ["-f", str(compose)])
            single_env = root / "single.env"
            single_env.write_text("PAIOS_DEPLOYMENT=single-host\n")
            self.assertEqual(watchdog.compose_files(compose, single_env),
                             ["-f", str(compose), "-f", str(compose.parent / "compose.single-host.yaml")])
            timing = root / "timing.json"
            timing.write_text(json.dumps(record()["timing"]))
            cand, prev = root / "releases/cand", root / "releases/prev"
            for directory in (cand, prev):
                (directory / ".release").mkdir(parents=True)
                (directory / ".release/env").write_text("PAIOS_DEPLOYMENT=single-host\n")
                write_roles(directory)
            cand_img, prev_img = "sha256:" + "a" * 64, "sha256:" + "b" * 64
            compose_calls = []
            def docker(command, **options):
                if command[1] == "compose":
                    compose_calls.append(command)
                    is_prev = "/prev/" in command[command.index("--env-file") + 1]
                    img = options["env"].get("PAIOS_GATEWAY_IMAGE", prev_img if is_prev else cand_img)
                    return json.dumps({"services": {"gateway": {"image": img}}}) + "\n"
                if command[1] == "ps":
                    return "running-gateway\n"
                if command[1] == "image":
                    return json.dumps([{"Id": command[-1]}])
                if command[1] == "container":
                    return json.dumps([{"Image": prev_img}])
                raise AssertionError(command)
            with (root / "release.lock").open("a") as lock:
                args = ["producer", "--lock-fd", str(lock.fileno()), "--state-dir", str(root), "--release-id", "sh-1",
                        "--project", "paios-fresh", "--profile", "production", "--root", str(root),
                        "--candidate-release", str(cand), "--previous-release", str(prev),
                        "--timing", str(timing), "--compose-profile", "single-host", "--compose-profile", "owner-mac",
                        "--mode", "prepare"]
                with patch("subprocess.check_output", side_effect=docker), patch.object(sys, "argv", args):
                    producer.main()
            self.assertTrue(all("--profile" in c and "single-host" in c and "owner-mac" in c and "production" not in c[c.index("--profile"):] for c in compose_calls))
            self.assertTrue(all(any(arg.endswith("/compose.single-host.yaml") for arg in c) for c in compose_calls))
            pending = json.loads((root / "pending-sh-1.json").read_text())
            self.assertEqual(pending["profiles"], ["single-host", "owner-mac"])
            self.assertNotIn("owner", pending)
            os.symlink("releases/cand", root / "current")
            os.symlink("releases/prev", root / "previous")
            (root / "release.json").write_text(json.dumps(pending))
            platform = Platform(root)
            with (root / "release.lock").open("a") as lock, \
                    patch.object(release_compose, "image_id", side_effect=lambda ref: ref), \
                    patch.object(watchdog_platform.subprocess, "run"), \
                    patch("os.execvpe") as execute:
                platform.lock = lock
                platform.rollback(pending)
            up_cmd = execute.call_args.args[1]
            self.assertIn("--profile", up_cmd)
            profiles_passed = [up_cmd[i + 1] for i, a in enumerate(up_cmd) if a == "--profile"]
            self.assertEqual(profiles_passed, ["single-host", "owner-mac"])
            # Without owner, notify writes rollback_healthy and Watchdog transitions to notified without HTTP calls.
            platform.http = MagicMock(open=MagicMock(side_effect=AssertionError("must not deliver without owner")))
            platform.notify(pending, {"attempted_at": 0, "reason": "unhealthy_window"})
            events = [json.loads(line) for line in (root / "events.jsonl").read_text().splitlines()]
            self.assertEqual([e["event"] for e in events], ["rollback_healthy"])
            # Missing profiles rejected by validate().
            no_profiles = dict(pending)
            del no_profiles["profiles"]
            with self.assertRaisesRegex(ValueError, "compose profiles"):
                watchdog.validate(no_profiles)

if __name__ == "__main__":
    unittest.main()


class WatchdogModelDifferenceNotice(unittest.TestCase):
    def test_automatic_rollback_notice_lists_model_differences(self):
        """N16-DELTA-D-RR3-P0-02: the watchdog never waits for an OK; it tells the owner what changed."""
        differences = [{"role": "executor/executor.thorough", "consumer": "phone executor (N15 image Mobilerun YAML)",
                        "saved": {"model_id": "glm-5.3-flash"}, "effective": {"model_id": "zai-org/GLM-5.3-Flash"}}]
        with tempfile.TemporaryDirectory() as temporary:
            candidate = Path(temporary) / "cand"
            (candidate / ".release").mkdir(parents=True)
            (candidate / ".release/watchdog-memory-projection.json").write_text(
                json.dumps({"model_settings_rollback": {"differences": differences}}))
            release = {**record(), "candidate_release": str(candidate)}
            platform = Platform(Path(temporary))
            sent = []

            class Response(io.BytesIO):
                def __enter__(self): return self
                def __exit__(self, *args): return False

            def open_request(request, timeout):
                body = json.loads(request.data)
                sent.append(body)
                return Response(json.dumps({"status": "delivered", "system_event_id": body["id"]}).encode())
            platform.http = MagicMock(open=open_request)
            original = Path.read_text
            with patch.object(Path, "read_text", autospec=True, side_effect=lambda path, *a, **k:
                              "synthetic-service-token" if str(path) == "/run/secrets/hermes-internal.key" else original(path, *a, **k)):
                platform.notify(release, {"attempted_at": 0, "reason": "unhealthy"})
        self.assertIn("executor/executor.thorough", sent[0]["text"])
        self.assertIn("zai-org/GLM-5.3-Flash", sent[0]["text"])
        self.assertEqual(sent[0]["system_event"]["model_differences"], differences)

    def test_automatic_rollback_notice_deduplicates_images_with_previous(self):
        services = [
            {"service": "builder-sandbox", "variable": "PAIOS_WORKSHOP_IMAGE", "candidate": "sha256:" + "d" * 64, "previous": None},
            {"service": "builder-sandbox-link", "variable": "PAIOS_WORKSHOP_IMAGE", "candidate": "sha256:" + "d" * 64, "previous": None},
            {"service": "gateway", "variable": "PAIOS_GATEWAY_IMAGE", "candidate": "sha256:" + "a" * 64, "previous": "sha256:" + "b" * 64},
            {"service": "hermes", "variable": "PAIOS_HERMES_IMAGE", "candidate": "sha256:" + "c" * 64, "previous": "sha256:" + "e" * 64},
            {"service": "task-watchdog", "variable": "PAIOS_GATEWAY_IMAGE", "candidate": "sha256:" + "a" * 64, "previous": "sha256:" + "b" * 64},
            {"service": "workshop", "variable": "PAIOS_WORKSHOP_IMAGE", "candidate": "sha256:" + "d" * 64, "previous": "sha256:" + "f" * 64},
            {"service": "workshop-builder", "variable": "PAIOS_HERMES_IMAGE", "candidate": "sha256:" + "c" * 64, "previous": None},
            {"service": "workshop-link", "variable": "PAIOS_WORKSHOP_IMAGE", "candidate": "sha256:" + "d" * 64, "previous": "sha256:" + "f" * 64},
        ]
        with tempfile.TemporaryDirectory() as temporary:
            candidate = Path(temporary) / "cand"
            (candidate / ".release").mkdir(parents=True)
            release = {**record(), "candidate_release": str(candidate), "services": services}
            platform = Platform(Path(temporary))
            sent = []

            def open_request(request, timeout):
                body = json.loads(request.data)
                sent.append(body)
                return io.BytesIO(json.dumps({"status": "delivered", "system_event_id": body["id"]}).encode())
            platform.http = MagicMock(open=open_request)
            original = Path.read_text
            with patch.object(Path, "read_text", autospec=True, side_effect=lambda path, *a, **k:
                              "synthetic-service-token" if str(path) == "/run/secrets/hermes-internal.key" else original(path, *a, **k)):
                platform.notify(release, {"attempted_at": 0, "reason": "unhealthy_window"})
            events = [json.loads(line) for line in (Path(temporary) / "events.jsonl").read_text().splitlines()]
        event = sent[0]["system_event"]
        images = event["images"]
        self.assertEqual(images, [services[2], services[3], services[5]])
        self.assertTrue(1 <= len(images) <= 4)
        for image in images:
            self.assertRegex(image["candidate"], r"^sha256:[a-f0-9]{64}$")
            self.assertRegex(image["previous"], r"^sha256:[a-f0-9]{64}$")
        self.assertEqual(event["type"], "release_rollback")
        self.assertEqual(event["reason"], "unhealthy_window")
        self.assertEqual([row["event"] for row in events], ["rollback_healthy_notified"])


class ReleaseBoundaryTests(unittest.TestCase):
    @staticmethod
    def write_contract(release_dir, contract):
        cloud = release_dir / "deploy/cloud"
        cloud.mkdir(parents=True, exist_ok=True)
        (cloud / "release-contract.json").write_text(json.dumps(contract))

    def test_watchdog_rollback_enforces_boundary_transition(self):
        boundary = {
            "id": "care-v2",
            "at": 1,
            "why": "Care schema requires reconciliation",
            "blocks_direct_rollback": True,
            "requires_source_commit": None,
        }
        roles = json.loads((ROOT / "deploy/cloud/release-contract.json").read_text())["service_roles"]
        v2_gen0 = {"schema": "paios.release-contract.v2", "generation": 0, "boundaries": [], "service_roles": roles}
        v2_gen1 = {"schema": "paios.release-contract.v2", "generation": 1, "boundaries": [boundary], "service_roles": roles}
        cases = (
            ("blocked across boundary", v2_gen1, v2_gen0, True),
            ("allowed on follow-up hotfix", v2_gen1, v2_gen1, False),
        )
        for label, cand_contract, prev_contract, blocked in cases:
            with self.subTest(case=label), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary).resolve()
                cand, prev = root / "releases/cand", root / "releases/prev"
                for directory, contract in ((cand, cand_contract), (prev, prev_contract)):
                    (directory / ".release").mkdir(parents=True)
                    (directory / ".release/env").write_text("")
                    self.write_contract(directory, contract)
                os.symlink("releases/cand", root / "current")
                os.symlink("releases/prev", root / "previous")
                rel = {**record(), "root": str(root), "candidate_release": str(cand), "previous_release": str(prev),
                       "previous_compose": str(prev / ".release/watchdog-drill-1.compose.json")}
                write_previous_compose(rel)
                (root / "release.json").write_text(json.dumps(rel))
                platform = Platform(root)
                with (root / "release.lock").open("a") as lock, \
                        patch.object(release_compose, "image_id", side_effect=lambda ref: ref), \
                        patch.object(watchdog_platform.subprocess, "run"), \
                        patch("os.execvpe") as execute:
                    platform.lock = lock
                    if blocked:
                        with self.assertRaisesRegex(RuntimeError, r"^DIRECT_ROLLBACK_REQUIRES_RECONCILIATION$"):
                            platform.rollback(rel)
                        execute.assert_not_called()
                        self.assertEqual((root / "current").resolve(), cand)
                    else:
                        platform.rollback(rel)
                        execute.assert_called_once()
                        self.assertEqual((root / "current").resolve(), prev)

    def test_release_contract_validates_against_v2_schema(self):
        import jsonschema
        import yaml
        schema = json.loads((ROOT / "capability/contracts/release-contract.v2.schema.json").read_text())
        cloud = ROOT / "deploy/cloud"
        contract = json.loads((cloud / "release-contract.json").read_text())
        jsonschema.Draft7Validator.check_schema(schema)
        jsonschema.validate(contract, schema)
        compose_files = ("compose.yaml", "compose.archive.yaml", "compose.single-host.yaml",
                         "compose.workshop-client.yaml", "staging/compose.isolated.yaml",
                         "staging/compose.regression.yaml")
        services = {name for file in compose_files
                    for name in yaml.load((cloud / file).read_text(), Loader=yaml.BaseLoader)["services"]}
        self.assertEqual(set(contract["service_roles"]), services)
        with_boundaries = {
            **contract,
            "generation": 2,
            "boundaries": [
                {"id": "b1", "at": 1, "why": "first", "blocks_direct_rollback": True, "requires_source_commit": "a" * 40},
                {"id": "b2", "at": 2, "why": "second", "blocks_direct_rollback": False, "requires_source_commit": None},
            ],
        }
        jsonschema.validate(with_boundaries, schema)
        invalid_cases = (
            {**contract, "direct_rollback": False},
            {**contract, "generation": -1},
            {**contract, "boundaries": [{"id": "b", "at": 0, "why": "bad", "blocks_direct_rollback": True, "requires_source_commit": None}]},
            {**contract, "boundaries": [{"id": "b", "at": 1, "why": "bad", "blocks_direct_rollback": True, "requires_source_commit": "not-a-sha"}]},
            {**contract, "boundaries": [{"id": "b", "at": 1, "why": "bad", "blocks_direct_rollback": True, "requires_source_commit": None, "extra": 1}]},
            {**contract, "conditional_capability_packages": {"phone": "NOT_A_SWITCH"}},
        )
        for bad in invalid_cases:
            with self.assertRaises(jsonschema.ValidationError):
                jsonschema.validate(bad, schema)

    def test_single_host_watchdog_timing_validates(self):
        timing = json.loads((ROOT / "deploy/cloud/watchdog-timing.single-host.json").read_text())
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            cand, prev = root / "releases/cand", root / "releases/prev"
            for release in (cand, prev):
                write_roles(release, {"gateway": "unit:gateway"})
            item = {**record(), "root": str(root), "candidate_release": str(cand), "previous_release": str(prev),
                    "previous_compose": str(prev / ".release/watchdog-drill-1.compose.json"),
                    "profiles": ["single-host"], "timing": timing}
            item.pop("owner", None)
            self.assertEqual(watchdog.validate(item)["timing"], timing)

    def test_reentrant_platform_rollback_and_dual_port_observe(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            cand, prev = root / "releases/cand", root / "releases/prev"
            for directory in (cand, prev):
                (directory / ".release").mkdir(parents=True)
                (directory / ".release/env").write_text("")
                write_roles(directory)
            # Simulate mid-flight crash after pointers moved to prev/cand before docker-compose up finished.
            os.symlink("releases/prev", root / "current")
            os.symlink("releases/cand", root / "previous")
            rel = {**record(), "root": str(root), "candidate_release": str(cand), "previous_release": str(prev),
                   "previous_compose": str(prev / ".release/watchdog-drill-1.compose.json")}
            write_previous_compose(rel)
            (root / "release.json").write_text(json.dumps(rel))
            platform = Platform(root)
            with (root / "release.lock").open("a") as lock, \
                    patch.object(release_compose, "image_id", side_effect=lambda ref: ref), \
                    patch.object(watchdog_platform.subprocess, "run") as sub_run, \
                    patch("os.execvpe") as execute:
                platform.lock = lock
                platform.rollback(rel)
            # Candidate stop_writers was skipped on re-entry; previous compose up still ran.
            self.assertFalse(any("stop" in c.args[0] for c in sub_run.call_args_list))
            execute.assert_called_once()

            # observe() fails when :8787/healthz is 200 but :18661/health raises URLError.
            ok_resp = MagicMock()
            ok_resp.__enter__.return_value.status = 200
            inspection = {"Id": "c1", "Image": rel["services"][0]["candidate"], "RestartCount": 0,
                          "State": {"Running": True, "Health": {"Status": "healthy"}}}
            listing = [{"Id": "c1", "Labels": {"com.docker.compose.service": "gateway"}}]
            with patch.object(platform, "engine", side_effect=[listing, inspection]), \
                    patch.object(platform.http, "open", side_effect=[ok_resp, OSError("integration down")]):
                self.assertFalse(platform.observe(rel)[1])

    def test_watchdog_keeps_services_intent_until_verified_and_handles_reused_image_config_release(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            cand, prev = root / "releases/cand", root / "releases/prev"
            for directory in (cand, prev):
                (directory / ".release").mkdir(parents=True)
                (directory / ".release/env").write_text("")
                write_roles(directory)
            os.symlink("releases/cand", root / "current")
            os.symlink("releases/prev", root / "previous")
            same_img = "sha256:" + "a" * 64
            rel = {**record(), "root": str(root), "candidate_release": str(cand), "previous_release": str(prev),
                   "previous_compose": str(prev / ".release/watchdog-drill-1.compose.json"),
                   "services": [{"service": "gateway", "variable": "PAIOS_GATEWAY_IMAGE",
                                 "candidate": same_img, "previous": same_img}]}
            write_previous_compose(rel)
            (root / "release.json").write_text(json.dumps(rel))
            platform = Platform(root)
            now = [0]
            rows = {"gateway": {"id": "c1", "image": same_img, "restarts": 0, "running": True}}
            healthy = [False]
            watch = watchdog.Watchdog(platform, lambda: now[0], lambda: now[0])
            with (root / "release.lock").open("a") as lock, \
                    patch.object(platform, "observe", side_effect=lambda _: (copy.deepcopy(rows), healthy[0])), \
                    patch.object(release_compose, "image_id", side_effect=lambda ref: ref), \
                    patch.object(watchdog_platform.subprocess, "run"), \
                    patch("os.execvpe") as execute:
                platform.lock = lock
                # Reused image IDs must NOT be mistaken for previous while current -> cand.
                self.assertEqual(watch.tick(rel, None), "observing")
                now[0] = 10
                self.assertEqual(watch.tick(rel, None), "verifying")
                execute.assert_called_once()
            pointer_file = root / ".release-pointers.json"
            self.assertEqual(json.loads(pointer_file.read_text())["state"], "services")
            self.assertEqual((root / "current").resolve(), prev)
            # Recovery confirmation completes the pointer intent to 'done' once previous is healthy.
            state = json.loads((root / "drill-1.json").read_text())
            healthy[0] = True
            with patch.object(platform, "observe", side_effect=lambda _: (copy.deepcopy(rows), healthy[0])), \
                    patch.object(platform, "notify") as notify:
                now[0] = 11
                self.assertEqual(watch.tick(rel, state), "verifying")
                self.assertEqual(json.loads(pointer_file.read_text())["state"], "services")
                now[0] = 14
                self.assertEqual(watch.tick(rel, state), "notified")
                notify.assert_called_once()
            self.assertEqual(json.loads(pointer_file.read_text())["state"], "done")

            # watchdog-record --mode arm rejects a current pointer that still points to previous.
            spec = importlib.util.spec_from_file_location("producer", ROOT / "deploy/cloud/watchdog-record.py")
            producer = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(producer)
            rel2 = {**rel, "release_id": "drill-2",
                    "previous_compose": str(prev / ".release/watchdog-drill-2.compose.json")}
            write_previous_compose(rel2)
            rel2["previous_compose_sha256"] = watchdog_platform.hashlib.sha256(
                Path(rel2["previous_compose"]).read_bytes()).hexdigest()
            (root / "pending-drill-2.json").write_text(json.dumps(rel2))
            timing = root / "timing.json"
            timing.write_text(json.dumps(rel2["timing"]))
            with (root / "release.lock").open("a") as lock, \
                    patch("subprocess.check_output", side_effect=lambda cmd, **k: "c1\n" if cmd[1] == "ps" else json.dumps([{"Image": same_img}])), \
                    patch.object(sys, "argv", ["producer", "--lock-fd", str(lock.fileno()), "--state-dir", str(root),
                                               "--release-id", "drill-2", "--project", "paios", "--profile", "production",
                                               "--root", str(root), "--candidate-release", str(cand),
                                               "--previous-release", str(prev), "--timing", str(timing),
                                               "--compose-profile", "production", "--mode", "arm"]):
                with self.assertRaisesRegex(ValueError, "current release pointer"):
                    producer.main()
