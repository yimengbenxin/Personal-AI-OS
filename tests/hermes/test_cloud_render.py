"""Local config rendering only; no Docker, network, credentials or host installation."""
import json
import re
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit
from io import BytesIO
import runpy
import yaml

ROOT = Path(__file__).resolve().parents[2]
CANONICAL = "https://bj.xn--fsq092h.xn--0zwm56d:9443"


class CloudRenderTests(unittest.TestCase):
    def test_owner_mac_initializes_empty_bootstrap_placeholder_without_rotating_keys(self):
        with tempfile.TemporaryDirectory() as temporary:
            secrets = Path(temporary)
            environment = dict(os.environ, PAIOS_PHONE_PROVIDER="off")
            subprocess.run([sys.executable, str(ROOT / "deploy/cloud/prepare-secrets.py"),
                            "--secrets-dir", str(secrets), "--public-host", "fixture.invalid",
                            "--public-ipv4", "192.0.2.10"], env=environment, check=True, capture_output=True)
            relay = secrets / "owner-mac-relay.json"
            self.assertEqual(relay.read_bytes(), b"")
            command = [sys.executable, str(ROOT / "deploy/cloud/prepare-owner-mac.py"),
                       "--secrets-dir", str(secrets), "--relay-host", "fixture.invalid"]
            subprocess.run(command, check=True, capture_output=True)
            original = relay.read_bytes()
            configured = json.loads(original)
            self.assertTrue(configured["token"] and configured["admin_password"])
            self.assertEqual(relay.stat().st_mode & 0o777, 0o600)
            subprocess.run(command, check=True, capture_output=True)
            self.assertEqual(relay.read_bytes(), original)
            failed = subprocess.run(command[:-1] + ["different.invalid"], capture_output=True)
            self.assertNotEqual(failed.returncode, 0)
            self.assertEqual(relay.read_bytes(), original)

    def test_owner_mac_rejects_nonempty_invalid_configuration_without_overwriting_it(self):
        with tempfile.TemporaryDirectory() as temporary:
            secrets = Path(temporary)
            relay = secrets / "owner-mac-relay.json"
            for content in (" ", "{invalid", "{}"):
                relay.write_text(content)
                failed = subprocess.run([sys.executable, str(ROOT / "deploy/cloud/prepare-owner-mac.py"),
                    "--secrets-dir", str(secrets), "--relay-host", "fixture.invalid"], capture_output=True)
                self.assertNotEqual(failed.returncode, 0)
                self.assertEqual(relay.read_text(), content)
                self.assertFalse((secrets / "owner-mac-frps.toml").exists())

    def single_host_overlay(self):
        class ComposeLoader(yaml.SafeLoader):
            pass
        ComposeLoader.add_constructor("!override", lambda loader, node: loader.construct_sequence(node))
        ComposeLoader.add_constructor("!reset", lambda loader, node: loader.construct_mapping(node))
        return yaml.load((ROOT / "deploy/cloud/compose.single-host.yaml").read_text(), Loader=ComposeLoader)

    def test_single_host_keeps_owner_mac_shared_directory_permissions(self):
        services = self.single_host_overlay()["services"]
        self.assertIn("${PAIOS_SECRETS_DIR:?}/owner-mac:/run/owner-mac", services["gateway"]["volumes"])
        self.assertIn("${PAIOS_SECRETS_DIR:?}/owner-mac:/run/owner-mac:ro", services["hermes"]["volumes"])
        self.assertIn("${PAIOS_SECRETS_DIR:?}:/run/secrets:ro", services["gateway"]["volumes"])
        # Hermes mounts only its own key files, never the whole secrets directory (deploy-credential isolation).
        self.assertNotIn("${PAIOS_SECRETS_DIR:?}:/run/secrets:ro", services["hermes"]["volumes"])
        self.assertIn("${PAIOS_SECRETS_DIR:?}/hermes-api.key:/run/secrets/hermes-api.key:ro", services["hermes"]["volumes"])

    def test_single_host_includes_watchdogs_without_local_builder(self):
        services = self.single_host_overlay()["services"]
        for name in ("task-watchdog", "release-watchdog"):
            self.assertEqual(services[name]["profiles"], ["single-host"], name)
        for name in ("compose.yaml", "compose.single-host.yaml", "staging/compose.isolated.yaml",
                     "release-contract.json", "release_checks.py"):
            self.assertNotRegex((ROOT / "deploy/cloud" / name).read_text(),
                                r"workshop-builder|builder-sandbox|builder-credentials|PAIOS_BUILDER_(URL|TOKEN_FILE)", name)

    def test_migrate_compose_cloud_accepts_repeatable_profiles_and_stage_default(self):
        import importlib.util
        from types import SimpleNamespace
        spec = importlib.util.spec_from_file_location("migrate_cli", ROOT / "deploy/cloud/migrate.py")
        migrate = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(migrate)
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            compose = root / "compose.yaml"
            env_beijing = root / "beijing.env"
            env_single = root / "single.env"
            env_beijing.write_text("PAIOS_PROJECT=bj\n")
            env_single.write_text("PAIOS_DEPLOYMENT=single-host\n")
            self.assertEqual(
                migrate.compose_cloud(SimpleNamespace(compose=str(compose), env_file=str(env_beijing))),
                ["docker", "compose", "--env-file", str(env_beijing), "-f", str(compose), "--profile", "production"])
            self.assertEqual(
                migrate.compose_cloud(SimpleNamespace(compose=str(compose), env_file=str(env_beijing), profile=[]), "staging"),
                ["docker", "compose", "--env-file", str(env_beijing), "-f", str(compose), "--profile", "staging"])
            self.assertEqual(
                migrate.compose_cloud(SimpleNamespace(compose=str(compose), env_file=str(env_single),
                                                      profile=["single-host", "owner-mac"])),
                ["docker", "compose", "--env-file", str(env_single), "-f", str(compose),
                 "-f", str(root / "compose.single-host.yaml"), "--profile", "single-host", "--profile", "owner-mac"])
            self.assertEqual(
                migrate.compose_cloud(SimpleNamespace(compose=str(compose), env_file=str(env_beijing), profile="staging")),
                ["docker", "compose", "--env-file", str(env_beijing), "-f", str(compose), "--profile", "staging"])

    def test_single_host_preserves_bounded_workshop_and_output_volumes(self):
        base = yaml.safe_load((ROOT / "deploy/cloud/compose.yaml").read_text())
        overlay = self.single_host_overlay()
        for name in ("workshop-data", "desktop-out", "workshop-snapshots"):
            final = {**base["volumes"][name], **overlay.get("volumes", {}).get(name, {})}
            self.assertEqual(final["driver_opts"], base["volumes"][name]["driver_opts"])

    def test_first_run_prepares_bounded_workshop_before_starting_services(self):
        with tempfile.TemporaryDirectory() as temporary:
            base = Path(temporary).resolve()
            release_root = base / "release"
            root = release_root / "releases/deadbeef"
            cloud = root / "deploy/cloud"
            cloud.mkdir(parents=True)
            shutil.copyfile(ROOT / "deploy/cloud/build.sh", cloud / "build.sh")
            (release_root / "current").symlink_to(root)
            env = root / ".release/env"
            env.parent.mkdir(parents=True)
            env.write_text(f"PAIOS_PROJECT=fixture\nPAIOS_RELEASE_ROOT={release_root}\n"
                           f"PAIOS_SECRETS_DIR={base / 'secrets'}\nPAIOS_TLS_DIR={base / 'tls'}\n"
                           "PAIOS_PUBLIC_HOST=fixture.invalid\nPAIOS_PUBLIC_IPV4=192.0.2.10\nPAIOS_ENABLE_PHONE=0\n"
                           "PAIOS_GATEWAY_IMAGE=fixture-gateway:test\nPAIOS_HERMES_IMAGE=fixture-hermes:test\n"
                           "PAIOS_FRONT_IMAGE=fixture-front:test\nPAIOS_WORKSHOP_IMAGE=fixture-workshop:test\n"
                           "PAIOS_WATCHDOG_IMAGE=fixture-watchdog:test\n")
            bin_dir = base / "bin"
            bin_dir.mkdir()
            calls = base / "commands.jsonl"
            docker_bin = bin_dir / "docker"
            docker_bin.write_text(f"#!{sys.executable}\nimport json,sys\nfrom pathlib import Path\n"
                f"with Path({str(calls)!r}).open('a') as out: out.write(json.dumps(sys.argv)+'\\n')\n")
            docker_bin.chmod(0o755)
            py_bin = bin_dir / "python3"
            py_bin.write_text(f"#!{sys.executable}\nimport json,os,sys\nfrom pathlib import Path\n"
                f"if len(sys.argv)>1 and sys.argv[1]=='migrate.py':\n"
                f"    with Path({str(calls)!r}).open('a') as out: out.write(json.dumps(sys.argv)+'\\n')\n"
                f"    sys.exit(73)\n"
                f"os.execv({sys.executable!r}, [{sys.executable!r}, *sys.argv[1:]])\n")
            py_bin.chmod(0o755)
            result = subprocess.run(["sh", str(cloud / "build.sh"), "--up", "--env-file", str(env)],
                # Exercise the admitted child; host admission has its own real-process regressions.
                env={**os.environ, "PAIOS_BUILD_DISK_GUARDED": "1",
                     "PAIOS_RELEASE_CONFIG": str(base / "release.json"),
                     "PATH": str(bin_dir) + ":" + os.environ["PATH"]}, capture_output=True)
            self.assertEqual(result.returncode, 73, result.stdout + result.stderr)
            rows = [json.loads(line) for line in calls.read_text().splitlines()]
            self.assertEqual(rows[-1][1:], ["migrate.py", "prepare-workshop", "--compose", "compose.yaml",
                                            "--env-file", str(env), "--profile", "single-host"])
            self.assertFalse(any("up" in row or "Dockerfile.gateway" in row for row in rows))

    def test_build_sh_up_creates_managed_release_handoff_and_records_images(self):
        with tempfile.TemporaryDirectory() as temporary:
            base = Path(temporary).resolve()
            checkout = base / "checkout"
            cloud = checkout / "deploy/cloud"
            cloud.mkdir(parents=True)
            (checkout / ".dockerignore").write_text(".git\ndeploy/cloud/.build\n.release\n**/.env\n")
            for src in (*(ROOT / "deploy/cloud").glob("*.py"), ROOT / "deploy/cloud/build.sh",
                        ROOT / "deploy/cloud/test-suites.json",
                        ROOT / "integrations/hermes/personal_aios/release_status.py",
                        ROOT / "integrations/hermes/personal_aios/model-settings-projection-layout.json"):
                dst = checkout / src.relative_to(ROOT)
                dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(src, dst)
            (cloud / "watchdog-timing.single-host.json").write_text(json.dumps({"poll_seconds": 5}) + "\n")
            subprocess.run(["git", "init", "-q", str(checkout)], check=True)
            subprocess.run(["git", "-C", str(checkout), "add", "."], check=True)
            subprocess.run(["git", "-C", str(checkout), "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
                            "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false",
                            "commit", "-qm", "initial"], check=True)
            commit = subprocess.run(["git", "-C", str(checkout), "rev-parse", "HEAD"],
                                    check=True, capture_output=True, text=True).stdout.strip()
            release_root = base / "release-root"
            release_config = base / "etc/release.json"
            watchdog_state = base / "watchdog-state"
            env_file = cloud / ".env"
            env_file.write_text(
                f"PAIOS_PROJECT=fresh-test\nPAIOS_RELEASE_ROOT={release_root}\n"
                f"PAIOS_SECRETS_DIR={base / 'secrets'}\nPAIOS_TLS_DIR={base / 'tls'}\n"
                f"PAIOS_WATCHDOG_STATE_DIR={watchdog_state}\n"
                "PAIOS_PUBLIC_HOST=fresh.invalid\nPAIOS_PUBLIC_IPV4=127.0.0.1\n"
                "PAIOS_BRAIN_MODEL=m\nPAIOS_BRAIN_BASE_URL=https://model.invalid\nPAIOS_BRAIN_API_KEY=sk-synthetic-secret\n"
                "PAIOS_ENABLE_PHONE=0\nPAIOS_ENABLE_OWNER_MAC=1\n"
                "PAIOS_GATEWAY_IMAGE=paios-gateway:0.1.7\nPAIOS_HERMES_IMAGE=paios-hermes:0.1.7\n"
                "PAIOS_FRONT_IMAGE=paios-front:0.1.7\nPAIOS_WORKSHOP_IMAGE=paios-workshop:0.1.7\n"
                "PAIOS_WATCHDOG_IMAGE=paios-watchdog:0.1.7\n")
            bin_dir = base / "bin"
            bin_dir.mkdir()
            calls = base / "calls.jsonl"
            digests = {f"paios-{r}:0.1.7": "sha256:" + str(i) * 64
                       for i, r in enumerate(("gateway", "hermes", "front", "workshop", "watchdog"))}
            (bin_dir / "docker").write_text(f"""#!{sys.executable}
import json, os, sys
from pathlib import Path
with Path({str(calls)!r}).open('a') as out:
    out.write(json.dumps({{'cwd': os.getcwd(), 'argv': sys.argv}}) + '\\n')
args = sys.argv[1:]
if args[:3] == ['image', 'inspect', '--format']:
    ref = args[4]
    print({digests!r}.get(ref, ref if ref in set({digests!r}.values()) else ''))
elif args[:1] == ['run'] and 'prepare-build.py' in args:
    b = Path(os.getcwd()) / '.build'
    b.mkdir(exist_ok=True)
    (b / 'front.conf').write_text('server {{}}\\n')
    (b / 'paios_roaming_guard.js').write_text('// guard\\n')
elif args[:1] == ['compose'] and 'config' in args and '--services' in args:
    print('gateway\\nhermes\\nfront')
""")
            (bin_dir / "docker").chmod(0o755)
            (bin_dir / "python3").write_text(f"""#!{sys.executable}
import json, os, sys
from pathlib import Path
if len(sys.argv) > 1 and sys.argv[1] in ('migrate.py', 'build_images.py'):
    with Path({str(calls)!r}).open('a') as out:
        out.write(json.dumps({{'cwd': os.getcwd(), 'argv': sys.argv}}) + '\\n')
    sys.exit(0)
os.execv({sys.executable!r}, [{sys.executable!r}, *sys.argv[1:]])
""")
            (bin_dir / "python3").chmod(0o755)
            run_env = {**os.environ, "PAIOS_BUILD_DISK_GUARDED": "1",
                       "PAIOS_RELEASE_CONFIG": str(release_config),
                       "PATH": str(bin_dir) + ":" + os.environ["PATH"]}
            first = subprocess.run(["sh", str(cloud / "build.sh"), "--up", "--env-file", str(env_file)],
                                   env=run_env, capture_output=True, text=True)
            self.assertEqual(first.returncode, 0, first.stdout + first.stderr)
            target = (release_root / "releases" / commit[:8]).resolve()
            self.assertEqual((release_root / "current").resolve(), target)
            self.assertTrue((release_root / "repo/HEAD").is_file())
            self.assertTrue((release_root / "watchdog-timing.json").is_file())
            # Release config matches the formal contract and never persists *_API_KEY.
            cfg = json.loads(release_config.read_text())
            self.assertEqual(set(cfg), {"root", "stage", "project", "profiles", "repo",
                                        "build_public_env", "native_root", "timing"})
            self.assertEqual(cfg["stage"], "production")
            self.assertEqual(cfg["project"], "fresh-test")
            self.assertEqual(cfg["profiles"], ["single-host", "owner-mac"])
            self.assertEqual(cfg["native_root"], str(release_root / "hermes-native"))
            self.assertEqual(cfg["build_public_env"]["PAIOS_DEPLOYMENT"], "single-host")
            self.assertEqual(cfg["build_public_env"]["PAIOS_FRONT_LIVE_DIR"], str(release_root / "front-live"))
            self.assertEqual(cfg["build_public_env"]["PAIOS_SINGLE_HOST_MAC_ROOT"], "/run/owner-mac")
            self.assertFalse(any(k.endswith("_API_KEY") for k in cfg["build_public_env"]))
            # Immutable image IDs were written back to current/.release/env and front files copied to front-live.
            rel_env = dict(line.split("=", 1) for line in (target / ".release/env").read_text().splitlines() if "=" in line)
            for role, tag in [(r, f"paios-{r}:0.1.7") for r in ("gateway", "hermes", "front", "workshop", "watchdog")]:
                self.assertEqual(rel_env[f"PAIOS_{role.upper()}_IMAGE"], digests[tag])
            self.assertEqual((release_root / "front-live/front.conf").read_text(), "server {}\n")
            self.assertEqual((release_root / "front-live/paios_roaming_guard.js").read_text(), "// guard\n")
            # Zero docker calls ran from the checkout; task-watchdog-token ran before full compose up.
            rows = [json.loads(line) for line in calls.read_text().splitlines()]
            self.assertTrue(all(Path(r["cwd"]).resolve() == target / "deploy/cloud" for r in rows), rows)
            compose_rows = [r["argv"] for r in rows if r["argv"][0].endswith("/docker") and r["argv"][1] == "compose"]
            self.assertTrue(all("-p" in a and "fresh-test" in a and "compose.single-host.yaml" in a for a in compose_rows))
            tok_idx = next(i for i, a in enumerate(compose_rows) if "task-watchdog-token" in a)
            up_idx = next(i for i, a in enumerate(compose_rows) if "up" in a and "--force-recreate" in a)
            self.assertLess(tok_idx, up_idx)
            # Re-running from checkout once current exists is refused with ALREADY_MANAGED and no Docker calls.
            calls.write_text("")
            second = subprocess.run(["sh", str(cloud / "build.sh"), "--up", "--env-file", str(env_file)],
                                    env=run_env, capture_output=True, text=True)
            self.assertEqual(second.returncode, 2)
            self.assertIn("ALREADY_MANAGED", second.stderr)
            self.assertEqual(calls.read_text(), "")
            # Resuming from current with immutable image IDs skips build_images and preserves front-live inode.
            front_inode = (release_root / "front-live/front.conf").stat().st_ino
            resumed = subprocess.run(["sh", str(release_root / "current/deploy/cloud/build.sh"),
                                      "--up", "--env-file", str(release_root / "current/.release/env")],
                                     env=run_env, capture_output=True, text=True)
            self.assertEqual(resumed.returncode, 0, resumed.stdout + resumed.stderr)
            resume_rows = [json.loads(line) for line in calls.read_text().splitlines()]
            self.assertFalse(any("build_images.py" in r["argv"] for r in resume_rows))
            self.assertTrue(any("prepare-build.py" in r["argv"] and "--config-only" in r["argv"] for r in resume_rows))
            self.assertEqual((release_root / "front-live/front.conf").stat().st_ino, front_inode)

    def copy_renderer(self, root):
        for relative in ("deploy/cloud/prepare-build.py", "deploy/cloud/release_migrations.py", "deploy/cloud/staging_config.py",
                         "deploy/cloud/cloud.json", "deploy/cloud/release-contract.json",
                         "deploy/cloud/single_host_models.py", "deploy/cloud/model-settings-import.example.json",
                         "deploy/cloud/front.conf.in", "deploy/cloud/paios-staging-snapshot.timer",
                         "deploy/cloud/paios_roaming_guard.js.in"):
            target = root / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / relative, target)

    def test_render_prunes_conditional_packages_for_both_hermes_and_gateway(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            self.copy_renderer(root)
            base_env = {k: v for k, v in os.environ.items() if not k.startswith("PAIOS_")}
            base_env.update(PAIOS_PUBLIC_HOST="single.example.invalid", PAIOS_BRAIN_MODEL="fixture-brain",
                            PAIOS_BRAIN_BASE_URL="https://model.invalid/v1",
                            PAIOS_BRAIN_CONTEXT_LIMIT="32768", PAIOS_BRAIN_MAX_OUTPUT_TOKENS="128")
            script = str(root / "deploy/cloud/prepare-build.py")
            prod_path = root / "deploy/cloud/.build/production.json"
            packages_ts = ROOT / "01-product-half-finished/backend/services/personal-aios-integration/src/capability/packages.ts"

            def gateway_packages(config_path):
                code = ("import {packageCatalog} from " + json.dumps(str(packages_ts)) + ";"
                        "console.log(JSON.stringify([...new Set([...packageCatalog().values()].map(t=>t.package))].sort()));")
                env = {k: v for k, v in os.environ.items() if not k.startswith("PAIOS_")}
                env["PAIOS_PRODUCT_CONFIG"] = str(config_path)
                out = subprocess.run(["node", "--input-type=module", "-e", code], env=env, check=True, capture_output=True, text=True).stdout
                return set(json.loads(out))

            # Beijing shape (no PAIOS_DEPLOYMENT): unchanged package lists, no single_host_flags.
            subprocess.run([sys.executable, script, "--config-only"], env=base_env, check=True, capture_output=True)
            beijing = json.loads(prod_path.read_text())
            self.assertNotIn("single_host_flags", beijing["capability_packages"])
            cloud_pkgs = json.loads((ROOT / "deploy/cloud/cloud.json").read_text())["capability_packages"]
            self.assertEqual(beijing["capability_packages"]["enabled"], cloud_pkgs["enabled"])
            self.assertEqual(beijing["capability_packages"]["gateway"], cloud_pkgs["gateway"])

            # Single-host all switches off: conditional packages pruned from both enabled and gateway.
            sh_env = {**base_env, "PAIOS_DEPLOYMENT": "single-host"}
            subprocess.run([sys.executable, script, "--config-only"], env=sh_env, check=True, capture_output=True)
            off_cfg = json.loads(prod_path.read_text())
            self.assertIs(off_cfg["desktop"]["enabled"], False)
            stage = json.loads((root / "deploy/cloud/.build/staging.json").read_text())
            for config in (beijing, off_cfg, stage):
                self.assertNotIn("build_activation_url", config["model_settings"])
            off_set = {"phone", "wechat-mac", "owner-mac", "desktop", "meeting-assistant", "mijia"}
            for field in ("enabled", "gateway"):
                self.assertEqual(off_set & set(off_cfg["capability_packages"][field]), set())
            self.assertEqual(off_set & gateway_packages(prod_path), set())

            # Single-host PAIOS_ENABLE_OWNER_MAC=1: desktop, owner-mac, meeting-assistant present on gateway without runtime env flags.
            subprocess.run([sys.executable, script, "--config-only"],
                           env={**sh_env, "PAIOS_ENABLE_OWNER_MAC": "1"}, check=True, capture_output=True)
            mac_cfg = json.loads(prod_path.read_text())
            self.assertIs(mac_cfg["desktop"]["enabled"], True)
            for field in ("enabled", "gateway"):
                self.assertTrue({"desktop", "owner-mac", "meeting-assistant"} <= set(mac_cfg["capability_packages"][field]))
                self.assertEqual({"phone", "wechat-mac", "mijia"} & set(mac_cfg["capability_packages"][field]), set())
            gw_mac = gateway_packages(prod_path)
            self.assertTrue({"desktop", "owner-mac", "meeting-assistant"} <= gw_mac)
            self.assertEqual({"phone", "wechat-mac", "mijia"} & gw_mac, set())

    def test_candidate_render_keeps_folding_off_without_a_formal_gate(self):
        for gate in ('', 'NOT_PASSED', 'PASS'):
            with self.subTest(gate=gate), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                self.copy_renderer(root)
                script = root / 'deploy/cloud/prepare-build.py'
                config = script.parent / 'cloud.json'
                product = json.loads(config.read_text())
                product['session_folding'] = True
                config.write_text(json.dumps(product))
                environment = dict(os.environ, PAIOS_PUBLIC_API_URL=CANONICAL,
                    PAIOS_LEGACY_PUBLIC_API_URLS='', PAIOS_SESSION_FOLDING='true',
                    PAIOS_FOLD_GATE=gate)
                subprocess.run([sys.executable, str(script), '--config-only'], env=environment,
                               check=True, capture_output=True)
                for name in ('production.json', 'staging.json'):
                    self.assertIs(json.loads((script.parent / '.build' / name).read_text())['session_folding'], False)

    def test_release_refuses_folding_before_any_candidate_service_starts(self):
        from types import SimpleNamespace
        sys.path.insert(0, str(ROOT / 'deploy/cloud'))
        import release
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            build = root / 'deploy/cloud/.build'
            build.mkdir(parents=True)
            (build / 'production.json').write_text(json.dumps({'storage_layout': 'files', 'session_folding': True}))
            def run(*args, **kwargs):
                self.fail('candidate service started before folding guard')
            with self.assertRaisesRegex(ValueError, 'N16_FOLDING_GATE_NOT_PASSED'):
                release.start(SimpleNamespace(config={}, suffix=''), root, run, {})

    def test_time_zone_default_override_private_config_and_staging(self):
        for zone in ('America/Los_Angeles', 'UTC', 'Asia/Taipei'):
            with self.subTest(zone=zone), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                self.copy_renderer(root)
                script = root / 'deploy/cloud/prepare-build.py'
                config = script.parent / 'cloud.json'
                product = json.loads(config.read_text())
                product['time_zone'] = 'Asia/Taipei'  # explicit instance override for this fixture
                del product['time_zone']  # public deployment has no private instance override
                config.write_text(json.dumps(product))
                environment = dict(os.environ, PAIOS_PUBLIC_API_URL=CANONICAL,
                                   PAIOS_LEGACY_PUBLIC_API_URLS='', TZ=zone, PAIOS_TIME_ZONE='')
                def render():
                    subprocess.run([sys.executable, str(script), '--config-only'], env=environment,
                                   check=True, capture_output=True)
                    return [json.loads((script.parent / '.build' / name).read_text())
                            for name in ('production.json', 'staging.json')]
                for output in render():
                    self.assertEqual(output['time_zone'], zone)
                    self.assertNotIn('day_timezone', output['payment'])
                self.assertIn('05:00 ' + zone, (script.parent / '.build/paios-staging-snapshot.timer').read_text())
                product['time_zone'] = 'Asia/Taipei'
                config.write_text(json.dumps(product))
                self.assertEqual(render()[0]['time_zone'], 'Asia/Taipei')
                environment['PAIOS_TIME_ZONE'] = zone
                self.assertEqual(render()[0]['time_zone'], zone)
                environment['PAIOS_TIME_ZONE'] = 'Invalid/Zone'
                self.assertNotEqual(subprocess.run([sys.executable, str(script), '--config-only'],
                    env=environment, capture_output=True).returncode, 0)

    def test_watch_routes_render_metadata_and_only_the_contract_long_poll_query(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            self.copy_renderer(root)
            environment = dict(os.environ, PAIOS_PUBLIC_API_URL=CANONICAL,
                               PAIOS_LEGACY_PUBLIC_API_URLS="")
            subprocess.run([sys.executable, str(root / "deploy/cloud/prepare-build.py"), "--config-only"],
                           env=environment, check=True, capture_output=True)
            build = root / "deploy/cloud/.build"
            for name in ("front.conf", "front-staging.conf"):
                front = (build / name).read_text()
                for route in ("/v1/realtime/watch-binding/credential", "/v1/watch/utterances", "/v1/watch/turns/"):
                    self.assertIn(route, front)
                for header in ("Turn-ID", "Codec", "Sample-Rate-Hz", "Channels", "Duration-Ms"):
                    self.assertIn("proxy_set_header X-Watch-" + header, front)
                self.assertIn("[?]wait=25$ 1;", front)
                self.assertIn("client_max_body_size 1000000;", front)
                self.assertIn("proxy_read_timeout 50s;", front)
            subprocess.run(["node", "--input-type=module", "-e", r"""
                import {pathToFileURL} from 'node:url';
                import assert from 'node:assert/strict';
                const guard = (await import(pathToFileURL(process.argv[1]))).default;
                function request(route, args) {
                    return {rawHeadersIn:[['Host','bj.xn--fsq092h.xn--0zwm56d:9443']], headersOut:{},
                        variables:{is_args:args ? '?' : '',args,paios_roaming_route_class:route},
                        return(status){this.status=status;}};
                }
                for (const [route,args,status] of [['watch_turn','wait=25',undefined],
                    ['watch_turn','wait=25&wait=25',400],['watch_turn','wait=26',400],
                    ['watch_utterance','wait=25',400],['realtime_watch_binding','wait=25',400]]) {
                    const r=request(route,args);guard.enforce(r);assert.equal(r.status,status);
                }
                """, str(build / "paios_roaming_guard.js")], check=True, capture_output=True, env=environment)

    def test_acme_exec_hook_uses_unicode_zone_and_cleans_only_its_txt(self):
        calls = []
        def response(url, **_):
            query = parse_qs(urlsplit(url).query)
            calls.append(query)
            action = query["Action"][0]
            if action == "DescribeDomains":
                result = {"TotalCount": 1, "Domains": {"Domain": [
                    {"DomainName": "示例.测试", "PunyCode": "xn--fsq092h.xn--0zwm56d"}]}}
            elif action == "DescribeDomainRecords":
                result = {"DomainRecords": {"Record": [
                    {"RR": "_acme-challenge.bj", "Type": "TXT", "Value": "fixture-txt", "RecordId": "owned"},
                    {"RR": "_acme-challenge.bj", "Type": "TXT", "Value": "other-txt", "RecordId": "other"}]}}
            else:
                result = {"RecordId": "owned"}
            return BytesIO(json.dumps(result).encode())
        for action in ("present", "cleanup"):
            with patch.dict(os.environ, ALICLOUD_ACCESS_KEY="fixture-id", ALICLOUD_SECRET_KEY="fixture-secret"), \
                    patch.object(sys, "argv", ["hook", action, "_acme-challenge.bj.xn--fsq092h.xn--0zwm56d.", "fixture-txt"]), \
                    patch("urllib.request.urlopen", side_effect=response):
                runpy.run_path(str(ROOT / "deploy/cloud/acme/alidns-hook.py"))
        zoned = [call for call in calls if "DomainName" in call]
        self.assertTrue(zoned)
        self.assertTrue(all(call["DomainName"] == ["示例.测试"] for call in zoned))
        deleted = [call["RecordId"] for call in calls if call["Action"] == ["DeleteDomainRecord"]]
        self.assertEqual(deleted, [["owned"]])

    def test_canonical_origin_overrides_stale_public_host(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            self.copy_renderer(root)
            environment = dict(os.environ, PAIOS_PUBLIC_HOST="ai.example.invalid",
                               PAIOS_PUBLIC_API_URL=CANONICAL, PAIOS_LIVEKIT_SIGNAL_PORT="17880",
                               PAIOS_STAGING_TLS_PORT="19443", PAIOS_TLS_PORT="9443",
                               PAIOS_LIVEKIT_URL="", PAIOS_LIVEKIT_API_URL="", PAIOS_LEGACY_PUBLIC_API_URLS="")
            subprocess.run([sys.executable, str(root / "deploy/cloud/prepare-build.py"), "--config-only"],
                           env=environment, check=True, capture_output=True)
            build = root / "deploy/cloud/.build"
            front = (build / "front.conf").read_text()
            guard = (build / "paios_roaming_guard.js").read_text()
            self.assertIn("~^bj[.]xn--fsq092h[.]xn--0zwm56d$ 1;", front)
            self.assertIn("server_name bj.xn--fsq092h.xn--0zwm56d;", front)
            self.assertIn("Host bj.xn--fsq092h.xn--0zwm56d:9443;", front)
            self.assertIn("X-Forwarded-Host bj.xn--fsq092h.xn--0zwm56d:9443;", front)
            self.assertIn("EXACT_HOST = 'bj.xn--fsq092h.xn--0zwm56d:9443'", guard)
            self.assertNotIn("ai.example.invalid", front + guard)
            resources = json.loads((build / "production.json").read_text())["product_resources"]
            self.assertEqual(resources["public_api_url"], CANONICAL)
            self.assertEqual(resources["livekit_url"], "wss://bj.xn--fsq092h.xn--0zwm56d:9443")
            self.assertEqual(resources["livekit_api_url"], "http://127.0.0.1:17880")
            public = dict(line.split("=", 1) for line in (build / "production.public.env").read_text().splitlines())
            self.assertEqual(public["PAIOS_PUBLIC_API_URL"], CANONICAL)
            self.assertEqual(public["PAIOS_LIVEKIT_URL"], resources["livekit_url"])
            self.assertEqual(public["PAIOS_LIVEKIT_API_URL"], resources["livekit_api_url"])
            self.assertEqual(public["PAIOS_PUBLIC_HOST"], "bj.xn--fsq092h.xn--0zwm56d")
            stage = json.loads((build / "staging.json").read_text())["product_resources"]
            self.assertEqual(stage["public_api_url"], "https://bj.xn--fsq092h.xn--0zwm56d:19443")
            self.assertEqual(stage["legacy_public_api_urls"], "")
            self.assertEqual(public["PAIOS_STAGING_PUBLIC_API_URL"], stage["public_api_url"])
            self.assertEqual(public["PAIOS_STAGING_LIVEKIT_URL"], stage["livekit_url"])
            # An API rollback must preserve phase-2a media/signaling when explicitly configured.
            environment.update(PAIOS_PUBLIC_API_URL="https://ai.example.invalid",
                               PAIOS_LIVEKIT_URL="wss://bj.xn--fsq092h.xn--0zwm56d:9443",
                               PAIOS_LIVEKIT_API_URL="http://127.0.0.1:7880")
            subprocess.run([sys.executable, str(root / "deploy/cloud/prepare-build.py"), "--config-only"],
                           env=environment, check=True, capture_output=True)
            rollback = json.loads((build / "production.json").read_text())["product_resources"]
            self.assertEqual(rollback["public_api_url"], "https://ai.example.invalid")
            self.assertEqual(rollback["livekit_url"], "wss://bj.xn--fsq092h.xn--0zwm56d:9443")
            self.assertEqual(rollback["livekit_api_url"], "http://127.0.0.1:7880")
            self.assertIn("PAIOS_LIVEKIT_URL=wss://bj.xn--fsq092h.xn--0zwm56d:9443\n",
                          (build / "production.public.env").read_text())
            isolated = json.loads((build / "staging.json").read_text())["product_resources"]
            self.assertEqual(isolated["livekit_api_url"], "http://127.0.0.1:17880")
            stage_front = (build / "front-staging.conf").read_text()
            self.assertIn("server_name ai.example.invalid;", stage_front)
            self.assertNotIn("server_name ai.example.invalid:", stage_front)
            self.assertIn("Host ai.example.invalid:19443;", stage_front)
            self.assertIn("'ai.example.invalid:19443'", (build / "paios_roaming_guard-staging.js").read_text())

    def test_staging_has_independent_sni_and_no_edge_dependency(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            self.copy_renderer(root)
            env = dict(os.environ, PAIOS_PUBLIC_API_URL=CANONICAL,
                       PAIOS_STAGING_PUBLIC_HOST="staging.example.invalid", PAIOS_STAGING_TLS_PORT="19443",
                       PAIOS_LIVEKIT_URL="", PAIOS_LEGACY_PUBLIC_API_URLS="")
            subprocess.run([sys.executable, str(root / "deploy/cloud/prepare-build.py"), "--config-only"],
                           env=env, check=True, capture_output=True)
            build = root / "deploy/cloud/.build"
            front = (build / "front-staging.conf").read_text()
            public = dict(line.split("=", 1) for line in (build / "production.public.env").read_text().splitlines())
            self.assertEqual(public["PAIOS_WORKSHOP_DENY_HOSTS"], "bj.xn--fsq092h.xn--0zwm56d,staging.example.invalid")
            self.assertIn("server_name staging.example.invalid;", front)
            self.assertIn("~^staging[.]example[.]invalid$ 1;", front)
            self.assertIn("Host staging.example.invalid:19443;", front)
            self.assertIn("'staging.example.invalid:19443'", (build / "paios_roaming_guard-staging.js").read_text())
            for path in build.iterdir():
                text = path.read_text()
                self.assertNotIn("ai.example.invalid", text)
                # The only frp path is the owner-Mac relay location served by this front's own loopback frps.
                self.assertEqual(text.count("/~!frp"), 2 * text.count("location = /~!frp {"))
            relay = front[front.index("location = /~!frp {"):]
            relay = relay[:relay.index("\n    }\n")]
            self.assertIn("proxy_pass http://127.0.0.1:7000;", relay)
            self.assertIn("proxy_pass_request_headers on;", relay)
            # Every upstream is the rendered gateway/LiveKit authority or the in-namespace relay, never a hard-coded port.
            targets = set(re.findall(r"proxy_pass http://([^;]+);", front))
            self.assertEqual(targets - {"127.0.0.1:7000"}, {"127.0.0.1:8787", "127.0.0.1:7880"})
            self.assertEqual(json.loads((build / "staging.json").read_text())["product_resources"]["public_api_url"],
                             "https://staging.example.invalid:19443")

    def test_workshop_blocks_both_origins_and_distinct_public_livekit(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            self.copy_renderer(root)
            env = dict(os.environ, PAIOS_PUBLIC_HOST="stale.invalid", PAIOS_PUBLIC_API_URL=CANONICAL,
                       PAIOS_LEGACY_PUBLIC_API_URLS="https://ai.example.invalid",
                       PAIOS_LIVEKIT_URL="wss://media.example.invalid", PAIOS_LIVEKIT_API_URL="")
            subprocess.run([sys.executable, str(root / "deploy/cloud/prepare-build.py"), "--config-only"],
                           env=env, check=True, capture_output=True)
            build = root / "deploy/cloud/.build"
            public = dict(line.split("=", 1) for line in (build / "production.public.env").read_text().splitlines())
            self.assertEqual(public["PAIOS_WORKSHOP_DENY_HOSTS"],
                             "bj.xn--fsq092h.xn--0zwm56d,ai.example.invalid,media.example.invalid")
            resources = json.loads((build / "production.json").read_text())["product_resources"]
            self.assertEqual(resources["legacy_public_api_urls"], public["PAIOS_LEGACY_PUBLIC_API_URLS"])
            commands = {"iptables": 'printf "%s\\n" "$*" >> "$RULES"', "cp": "exit 73", "python3": "echo 192.0.2.99",
                        "getent": '''[ "$2" = "${FAIL_HOST:-}" ] && exit 2
case "$2" in
  bj.*) printf '192.0.2.10 STREAM\\n192.0.2.11 DGRAM\\n192.0.2.10 RAW\\n' ;;
  ai.*) printf '198.51.100.20 STREAM\\n' ;;
  media.*) printf '203.0.113.30 STREAM\\n' ;;
  *) exit 2 ;;
esac'''}
            for name, body in commands.items():
                path = root / name
                path.write_text("#!/bin/sh\n" + body + "\n")
                path.chmod(0o755)
            command = ["/bin/sh", str(ROOT / "deploy/cloud/workshop-start.sh")]
            rules = root / "rules"
            shell_env = {"PATH": str(root) + ":/usr/bin:/bin", "RULES": str(rules),
                         "PAIOS_WORKSHOP_DENY_HOSTS": public["PAIOS_WORKSHOP_DENY_HOSTS"]}
            self.assertEqual(subprocess.run(command, env=shell_env, capture_output=True).returncode, 73)
            for address in ("192.0.2.99", "192.0.2.10", "192.0.2.11", "198.51.100.20", "203.0.113.30"):
                self.assertEqual(rules.read_text().count(f"-A OUTPUT -d {address} -j REJECT\n"), 1)
            shell_env["FAIL_HOST"] = "ai.example.invalid"
            self.assertEqual(subprocess.run(command, env=shell_env, capture_output=True).returncode, 2)

    def test_invalid_origin_configuration_never_writes_runtime_or_workshop_output(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            self.copy_renderer(root)
            env = dict(os.environ, PAIOS_PUBLIC_API_URL=CANONICAL, PAIOS_LIVEKIT_URL="")
            for value in (CANONICAL, "https://ai.example/", "https://ai.example:443", " https://ai.example",
                          ",".join(f"https://old{i}.example" for i in range(9))):
                with self.subTest(legacy=value):
                    env["PAIOS_LEGACY_PUBLIC_API_URLS"] = value
                    result = subprocess.run([sys.executable, str(root / "deploy/cloud/prepare-build.py"), "--config-only"],
                                            env=env, capture_output=True)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertFalse((root / "deploy/cloud/.build/production.json").exists())
                    self.assertFalse((root / "deploy/cloud/.build/production.public.env").exists())

    def test_certificate_deploy_failure_keeps_turn_reload_pending(self):
        # A renewed cert may already exist when nginx reload fails. The next lego
        # check can skip the deploy hook, so the pending action must survive it.
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            certificates = root / "certificates"
            certificates.mkdir()
            tls = root / "tls"
            tls.mkdir()
            (certificates / "fixture.invalid.crt").write_text("synthetic certificate")
            (certificates / "fixture.invalid.key").write_text("synthetic key")
            for name, body in {
                "openssl": "printf 'fixture-public-key\\n'",
                "install": 'while [ "$#" -gt 2 ]; do shift; done; cp "$1" "$2"',
                "docker": "exit 73",
            }.items():
                tool = root / name
                tool.write_text("#!/bin/sh\n" + body + "\n")
                tool.chmod(0o755)
            env = dict(os.environ, PATH=str(root) + ":" + os.environ["PATH"],
                       PAIOS_DIRECT_HOST="fixture.invalid", PAIOS_ACME_PATH=str(root),
                       PAIOS_TLS_DIR=str(tls), PAIOS_FRONT_CONTAINER="fixture-front",
                       PAIOS_LIVEKIT_CONTAINER="fixture-livekit")
            result = subprocess.run(["sh", str(ROOT / "deploy/cloud/acme/deploy.sh")], env=env, capture_output=True)
            self.assertEqual(result.returncode, 73)
            self.assertEqual((tls / "turn-reload-required").read_text(), "fixture-livekit\n")
            self.assertEqual((tls / "fullchain.pem").read_text(), "synthetic certificate")
            self.assertIn("turn-reload-required", (ROOT / "deploy/cloud/acme/paios-acme-renew.service").read_text())

    def test_turn_defaults_disabled_and_explicit_config_is_preserved(self):
        with tempfile.TemporaryDirectory() as temporary:
            secrets = Path(temporary)
            for name in ("proxy-attestation", "livekit-api-key", "livekit-api-secret"):
                (secrets / name).write_text("synthetic-fixture-only")
            command = [sys.executable, str(ROOT / "deploy/cloud/prepare-secrets.py"),
                       "--secrets-dir", str(secrets), "--public-host", "bj.xn--fsq092h.xn--0zwm56d",
                       "--public-ipv4", "192.0.2.10", "--staging"]
            environment = dict(os.environ)
            environment.pop("PAIOS_STAGING_TURN_ENABLED", None)
            subprocess.run(command, env=environment, check=True, capture_output=True)
            self.assertEqual(json.loads((secrets / "livekit.yaml").read_text())["turn"], {"enabled": False})
            environment.update(PAIOS_STAGING_TURN_ENABLED="true", PAIOS_STAGING_TURN_TLS_PORT="15350")
            subprocess.run(command, env=environment, check=True, capture_output=True)
            config = json.loads((secrets / "livekit.yaml").read_text())
            self.assertTrue(config["turn"]["enabled"])
            self.assertEqual(config["turn"]["tls_port"], 15350)
            self.assertEqual(config["turn"]["domain"], "bj.xn--fsq092h.xn--0zwm56d")
            self.assertEqual(config["rtc"]["node_ip"], "192.0.2.10")

    def test_prepare_secrets_and_owner_mac_default_to_uid_10000_under_root(self):
        with tempfile.TemporaryDirectory() as temporary:
            secrets_dir = Path(temporary) / "secrets"
            chowned = []
            fchowned = []
            with patch("os.geteuid", return_value=0), \
                    patch("os.chown", side_effect=lambda p, u, g: chowned.append((Path(p).name, u, g))), \
                    patch("os.fchown", side_effect=lambda fd, u, g: fchowned.append((u, g))), \
                    patch.dict(os.environ, {"PAIOS_PHONE_PROVIDER": "off"}), \
                    patch.object(sys, "argv", ["prepare-secrets.py", "--secrets-dir", str(secrets_dir),
                                               "--public-host", "fixture.invalid", "--public-ipv4", "192.0.2.10"]):
                runpy.run_path(str(ROOT / "deploy/cloud/prepare-secrets.py"))
            self.assertIn(("secrets", 10000, 10000), chowned)
            self.assertIn(("secrets-capability", 10000, 10000), chowned)
            self.assertTrue(fchowned and all(pair == (10000, 10000) for pair in fchowned))

            chowned.clear()
            fchowned.clear()
            fake_stat = os.stat_result((0o40700, 1, 1, 1, 0, 0, 0, 0, 0, 0))
            real_stat = Path.stat
            with patch("os.geteuid", return_value=0), \
                    patch.object(Path, "stat", autospec=True,
                                 side_effect=lambda p, *a, **k: fake_stat if p == secrets_dir else real_stat(p, *a, **k)), \
                    patch("os.chown", side_effect=lambda p, u, g: chowned.append((Path(p).name, u, g))), \
                    patch("os.fchown", side_effect=lambda fd, u, g: fchowned.append((u, g))), \
                    patch.object(sys, "argv", ["prepare-owner-mac.py", "--secrets-dir", str(secrets_dir),
                                               "--relay-host", "fixture.invalid"]):
                runpy.run_path(str(ROOT / "deploy/cloud/prepare-owner-mac.py"))
            self.assertIn(("owner-mac", 10000, 10000), chowned)
            self.assertTrue(fchowned and all(pair == (10000, 10000) for pair in fchowned))

            # Re-running under default-root fixes existing root-owned managed credentials without rotating bytes.
            tls_dir = Path(temporary) / "tls"
            tls_dir.mkdir()
            (tls_dir / "fullchain.pem").write_bytes(b"existing-cert\n")
            (tls_dir / "privkey.pem").write_bytes(b"existing-key\n")
            before_api = (secrets_dir / "hermes-api.key").read_bytes()
            before_master = (secrets_dir / "model-settings-master.key").read_bytes()
            before_relay = (secrets_dir / "owner-mac-relay.json").read_bytes()
            chowned.clear()
            fchowned.clear()
            root_file_stat = os.stat_result((0o100600, 1, 1, 1, 0, 0, 0, 0, 0, 0))
            def root_stat(p, *a, **k):
                actual = real_stat(p, *a, **k)
                if not p.is_relative_to(Path(temporary)):
                    return actual
                return fake_stat if os.path.isdir(p) else root_file_stat
            with patch("os.geteuid", return_value=0), \
                    patch.object(Path, "stat", autospec=True, side_effect=root_stat), \
                    patch("os.chown", side_effect=lambda p, u, g: chowned.append((Path(p).name, u, g))), \
                    patch("os.fchown", side_effect=lambda fd, u, g: fchowned.append((u, g))), \
                    patch.dict(os.environ, {"PAIOS_PHONE_PROVIDER": "off"}), \
                    patch.object(sys, "argv", ["prepare-secrets.py", "--secrets-dir", str(secrets_dir),
                                               "--tls-dir", str(tls_dir),
                                               "--public-host", "fixture.invalid", "--public-ipv4", "192.0.2.10"]):
                runpy.run_path(str(ROOT / "deploy/cloud/prepare-secrets.py"))
            for name in ("hermes-api.key", "model-settings-master.key", "fullchain.pem", "privkey.pem", "owner-mac-relay.json"):
                self.assertIn((name, 10000, 10000), chowned)
            self.assertEqual((secrets_dir / "hermes-api.key").read_bytes(), before_api)
            self.assertEqual((secrets_dir / "model-settings-master.key").read_bytes(), before_master)
            self.assertEqual((tls_dir / "fullchain.pem").read_bytes(), b"existing-cert\n")

            chowned.clear()
            with patch("os.geteuid", return_value=0), \
                    patch.object(Path, "stat", autospec=True,
                                 side_effect=lambda p, *a, **k: (fake_stat if p == secrets_dir else root_file_stat)
                                 if p in (secrets_dir, secrets_dir / "owner-mac-relay.json") else real_stat(p, *a, **k)), \
                    patch("os.chown", side_effect=lambda p, u, g: chowned.append((Path(p).name, u, g))), \
                    patch("os.fchown", side_effect=lambda fd, u, g: fchowned.append((u, g))), \
                    patch.object(sys, "argv", ["prepare-owner-mac.py", "--secrets-dir", str(secrets_dir),
                                               "--relay-host", "fixture.invalid"]):
                runpy.run_path(str(ROOT / "deploy/cloud/prepare-owner-mac.py"))
            self.assertIn(("owner-mac-relay.json", 10000, 10000), chowned)
            self.assertEqual((secrets_dir / "owner-mac-relay.json").read_bytes(), before_relay)

            # Explicit --uid preserves existing credential ownership instead of forcing 10000.
            chowned.clear()
            with patch("os.geteuid", return_value=0), \
                    patch.object(Path, "stat", autospec=True, side_effect=root_stat), \
                    patch("os.chown", side_effect=lambda p, u, g: chowned.append((Path(p).name, u, g))), \
                    patch("os.fchown", side_effect=lambda fd, u, g: fchowned.append((u, g))), \
                    patch.dict(os.environ, {"PAIOS_PHONE_PROVIDER": "off"}), \
                    patch.object(sys, "argv", ["prepare-secrets.py", "--secrets-dir", str(secrets_dir),
                                               "--uid", "2000", "--public-host", "fixture.invalid",
                                               "--public-ipv4", "192.0.2.10"]):
                runpy.run_path(str(ROOT / "deploy/cloud/prepare-secrets.py"))
            self.assertEqual(chowned, [])


if __name__ == "__main__":
    unittest.main()
