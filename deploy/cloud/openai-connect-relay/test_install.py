"""Stage the real installer without writing host units or starting services."""
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parent


class InstallTests(unittest.TestCase):
    def test_renewal_units_watch_writes_and_restart_credential_snapshot(self):
        with tempfile.TemporaryDirectory(prefix="relay-install-") as directory:
            stage = Path(directory)
            units = stage / "etc/systemd/system"
            units.mkdir(parents=True)
            binary = stage / "bin"
            binary.mkdir()
            commands = stage / "commands"
            for name, body in {
                "id": "echo 0",
                "systemctl": 'printf "%s\\n" "$*" >> "$COMMAND_LOG"',
            }.items():
                path = binary / name
                path.write_text("#!/bin/sh\n" + body + "\n")
                path.chmod(0o755)
            certificate, key = stage / "chain.pem", stage / "key.pem"
            subprocess.run([
                "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
                "-keyout", str(key), "-out", str(certificate), "-days", "2",
                "-subj", "/CN=localhost",
            ], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            # Relocate only install destinations. All installer logic runs unchanged.
            installer = stage / "install.sh"
            installer.write_text((ROOT / "install.sh").read_text().replace(
                "/etc/systemd/system", str(units)
            ).replace("/opt/paios-openai-connect", str(stage / "opt/relay")))
            subprocess.run([
                "sh", str(installer), "198.51.100.99", str(certificate), str(key),
            ], cwd=ROOT, env={**os.environ, "PATH": str(binary) + os.pathsep + os.environ["PATH"],
                            "COMMAND_LOG": str(commands)}, check=True, stdout=subprocess.DEVNULL)
            watcher = units / "paios-openai-connect-certificates.path"
            self.assertTrue(watcher.exists(), "installer must deploy certificate watcher")
            settings = (units / "paios-openai-connect-certificates.path.d/site.conf").read_text()
            self.assertEqual(settings, f"[Path]\nPathChanged={certificate}\nPathChanged={key}\n")
            self.assertNotIn("PathModified", watcher.read_text() + settings)
            restart = (units / "paios-openai-connect-certificates.service").read_text()
            self.assertIn("Type=oneshot", restart)
            self.assertIn("ExecStart=/usr/bin/systemctl try-restart paios-openai-connect.service", restart)
            self.assertIn("enable paios-openai-connect-certificates.path", commands.read_text())
            self.assertIn("restart paios-openai-connect-certificates.path", commands.read_text())
            # Linux parses the actual installed units plus generated site drop-ins.
            analyzer = shutil.which("systemd-analyze")
            if analyzer:
                result = subprocess.run([
                    analyzer, "verify", str(units / "paios-openai-connect.service"),
                    str(watcher), str(units / "paios-openai-connect-certificates.service"),
                ], env={**os.environ, "SYSTEMD_UNIT_PATH": str(units) + ":"},
                    capture_output=True, text=True)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertNotRegex(result.stderr, r"Unknown (key|section)|Failed to parse|Invalid")


if __name__ == "__main__":
    unittest.main(verbosity=2)
