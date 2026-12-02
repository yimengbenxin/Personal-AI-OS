"""Local process lifecycle coverage; pass the compiled owner-ssh-audit executable."""
import base64
import json
import os
from pathlib import Path
import shlex
import signal
import subprocess
import sys
import tempfile
import time
import unittest

HELPER = str(Path(sys.argv.pop(1)).resolve())
for binary in (Path(HELPER), Path(HELPER).parent / 'owner-ssh-bin' / 'rm'):
    if b'OWNER_SSH_TEST_TRASH' not in binary.read_bytes():
        raise SystemExit('The helper and rm must use the isolated Trash test build')
APP = """
import subprocess, sys, time
from pathlib import Path
helper, marker = sys.argv[1:]
command = 'sleep 120 & echo $$ $! > "' + marker + '"; wait'
child = subprocess.Popen([helper, '--supervise', '/bin/sh', '-c', command], stdin=subprocess.PIPE)
Path(marker + '.helper').write_text(str(child.pid))
sys.stdin.buffer.read(1)
child.stdin.close()
child.wait(timeout=5)
"""


def wait_for(predicate):
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(0.02)
    raise AssertionError("Process lifecycle deadline exceeded")


def running(pid):
    result = subprocess.run(['/bin/ps', '-p', str(pid), '-o', 'stat='], capture_output=True, text=True)
    return result.returncode == 0 and not result.stdout.strip().startswith('Z')


class OwnerSSHLifecycleTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.apps = []
        self.owned = []
        self.unrelated = subprocess.Popen(['/bin/sleep', '120'])

    def tearDown(self):
        for app in self.apps:
            if app.poll() is None:
                app.stdin.close()
                app.wait(timeout=5)
        for pid in self.owned:
            if running(pid):
                os.kill(pid, signal.SIGKILL)
        self.unrelated.terminate()
        self.unrelated.wait(timeout=5)
        self.temp.cleanup()

    def start_app(self):
        marker = Path(self.temp.name) / str(len(self.apps))
        app = subprocess.Popen([sys.executable, '-c', APP, HELPER, str(marker)], stdin=subprocess.PIPE)
        self.apps.append(app)
        wait_for(lambda: marker.exists() and len(marker.read_text().split()) == 2 and marker.with_suffix('.helper').exists() and marker.with_suffix('.helper').read_text().strip())
        pids = [int(p) for p in marker.read_text().split()]
        self.owned += pids + [int(marker.with_suffix('.helper').read_text())]
        self.assertTrue(all(running(pid) for pid in pids))
        return app, pids

    def assert_stopped(self, pids):
        wait_for(lambda: all(not running(pid) for pid in pids))
        self.assertIsNone(self.unrelated.poll(), 'Unrelated same-user process must survive')

    def test_original_command_is_audited_and_executed(self):
        audit = Path(self.temp.name) / 'audit.jsonl'
        result = subprocess.run([HELPER, str(audit)], env={**os.environ, 'SSH_ORIGINAL_COMMAND': 'printf owner-ssh-test'}, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, 'owner-ssh-test')
        self.assertIn('printf owner-ssh-test', audit.read_text())

    def test_native_route_moves_to_trash_after_login_shell_setup(self):
        victim = Path(self.temp.name) / 'native-synthetic-victim'
        victim.write_text('preserve')
        trash = Path(self.temp.name) / 'trash'
        trash.mkdir()
        audit = Path(self.temp.name) / 'audit.jsonl'
        command = 'rm ' + shlex.quote(str(victim)) + '; printf other-command'
        env = {**os.environ, 'SSH_ORIGINAL_COMMAND': command, 'OWNER_SSH_TEST_TRASH': str(trash)}
        result = subprocess.run([HELPER, str(audit)], env=env, capture_output=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(victim.exists())
        self.assertEqual((trash / victim.name).read_text(), 'preserve')
        self.assertIn(b'other-command', result.stdout)

    def test_normal_exit(self):
        app, pids = self.start_app()
        app.stdin.close()
        self.assertEqual(app.wait(timeout=5), 0)
        self.assert_stopped(pids)

    def test_forced_kill_restart_pause_resume_pause(self):
        app, old = self.start_app()
        app.kill()
        app.wait(timeout=5)
        app.stdin.close()
        self.assert_stopped(old)
        for _ in range(2):
            restarted, current = self.start_app()
            restarted.stdin.close()
            self.assertEqual(restarted.wait(timeout=5), 0)
            self.assert_stopped(old + current)


class OwnerExecScopeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.trash = self.root / 'trash'
        self.trash.mkdir()
        self.identity = 'a' * 32
        self.token = 'b' * 32
        self.processes = []

    def tearDown(self):
        for process in reversed(self.processes):
            if process.poll() is None:
                if process.stdin:
                    process.stdin.close()
                try:
                    process.wait(timeout=6)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=5)
            for stream in (process.stdin, process.stdout, process.stderr):
                if stream and not stream.closed:
                    stream.close()
        self.temp.cleanup()

    def invoke(self, action, *command, identity=None, asynchronous=False):
        wire = shlex.join(['workshop-scope', action, self.token, identity or self.identity, *command])
        args = [HELPER, str(self.root / 'audit.jsonl'), self.identity]
        env = {**os.environ, 'SSH_ORIGINAL_COMMAND': wire, 'OWNER_SSH_TEST_TRASH': str(self.trash)}
        process = subprocess.Popen(args, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.processes.append(process)
        if asynchronous:
            return process
        out, err = process.communicate(timeout=8)
        return process.returncode, out.decode(), err.decode()

    def frames(self, output):
        frames = [json.loads(line) for line in output.splitlines()]
        data = b''.join(base64.b64decode(frame['data'], validate=True) for frame in frames if frame['type'] == 'output')
        results = [frame for frame in frames if frame['type'] == 'result']
        if results:
            self.assertEqual(len(results), 1)
            self.assertEqual(frames[-1], results[0])
        return data, results

    def start(self):
        process = self.invoke('start', asynchronous=True)
        wait_for(lambda: (self.root / 'exec-scopes' / self.identity / self.token / 'root').exists() or process.poll() is not None)
        self.assertIsNone(process.poll(), process.stderr.read().decode() if process.poll() is not None else '')
        return process

    def test_scope_exec_is_bound_and_does_not_log_command(self):
        root = self.start()
        code, output, error = self.invoke('exec', "printf '%s' 'quoted value'")
        data, results = self.frames(output)
        self.assertEqual((code, data, error), (0, b'quoted value', ''))
        self.assertEqual(results, [dict(type='result', started=True, state='succeeded', exit_status=0, reason_code=None)])
        one = self.invoke('exec', 'read -r item; printf %s "$item"', asynchronous=True)
        two = self.invoke('exec', 'read -r item; printf %s "$item"', asynchronous=True)
        self.assertEqual(self.frames(one.communicate(b'first', timeout=8)[0])[0], b'first')
        self.assertEqual(self.frames(two.communicate(b'second', timeout=8)[0])[0], b'second')
        self.assertEqual(self.invoke('exec', 'exit 7')[0], 7)
        self.assertEqual(self.invoke('exec', 'printf forbidden', identity='c' * 32)[2].strip(), 'EXEC_SCOPE_IDENTITY_MISMATCH')
        self.assertFalse((self.root / 'audit.jsonl').exists())
        self.assertEqual(self.invoke('revoke')[0], 0)
        root.stdin.close(); root.wait(timeout=6)
        self.assertEqual(self.invoke('start')[2].strip(), 'EXEC_SCOPE_REVOKED')
        self.assertEqual(self.invoke('exec', 'true')[2].strip(), 'EXEC_SCOPE_UNAVAILABLE')
        self.identity = 'd' * 32
        other = self.start()
        self.assertEqual(self.invoke('revoke')[0], 0)
        other.stdin.close(); other.wait(timeout=6)

    def test_scope_probe_waits_for_start_or_revocation(self):
        children = self.root / 'exec-scopes' / self.identity / self.token / 'children'
        probe = self.invoke('exec', '/usr/bin/true', asynchronous=True)
        wait_for(children.exists)
        root = self.start()
        output, error = probe.communicate(timeout=8)
        self.assertEqual((probe.returncode, error), (0, b''))
        self.assertEqual(self.frames(output)[1][0]['state'], 'succeeded')
        self.assertEqual(self.invoke('revoke')[0], 0)
        root.stdin.close(); root.wait(timeout=6)

        self.token = 'c' * 32
        children = self.root / 'exec-scopes' / self.identity / self.token / 'children'
        probe = self.invoke('exec', '/usr/bin/true', asynchronous=True)
        wait_for(children.exists)
        self.assertEqual(self.invoke('revoke')[0], 0)
        output, error = probe.communicate(timeout=8)
        self.assertNotEqual(probe.returncode, 0)
        self.assertEqual((output, error.strip()), (b'', b'EXEC_SCOPE_UNAVAILABLE'))

    def test_binary_streams_stdin_and_command_status_255_are_framed(self):
        self.start()
        script = 'import sys; data=sys.stdin.buffer.read(); sys.stdout.buffer.write(data); sys.stdout.flush(); sys.stderr.buffer.write(bytes([255,0,10])); sys.exit(255)'
        process = self.invoke('exec', shlex.join([sys.executable, '-c', script]), asynchronous=True)
        output, error = process.communicate(b'\x00\xfeinput\n', timeout=8)
        data, results = self.frames(output)
        self.assertEqual(error, b'')
        self.assertEqual(data, b'\x00\xfeinput\n\xff\x00\n')
        self.assertEqual(process.returncode, 255)
        self.assertEqual(results, [dict(type='result', started=True, state='failed', exit_status=255, reason_code=None)])

    def test_lost_exec_transport_does_not_synthesize_result(self):
        self.start()
        marker = self.root / 'started'
        process = self.invoke('exec', 'echo ready; echo $$ > ' + shlex.quote(str(marker)) + '; sleep 60', asynchronous=True)
        wait_for(marker.exists)
        process.kill()
        self.assertEqual(self.invoke('revoke')[0], 0)
        output, _ = process.communicate(timeout=8)
        self.assertEqual(self.frames(output)[1], [])
        wait_for(lambda: not running(int(marker.read_text())))

    def test_scoped_commands_move_expanded_arguments_and_scripts_to_trash(self):
        self.start()
        plain, variable, scripted = (self.root / name for name in ('plain #%.txt', 'variable', 'scripted'))
        for path in (plain, variable, scripted):
            path.write_text(path.name)
        directory = self.root / 'directory'
        directory.mkdir()
        (directory / 'contents').write_text('recoverable')
        option_name = self.root / '-rf'
        option_name.write_text('operand')
        script = self.root / 'remove.sh'
        script.write_text('rm "$1"\n')
        q = lambda path: shlex.quote(str(path))
        command = '; '.join([
            'rm ' + q('/' + str(plain)), 'rm -rf ' + q(directory),
            'flags=-f; rm "$flags" ' + q(variable),
            'sh ' + q(script) + ' ' + q(scripted),
            'cd ' + q(self.root) + '; rm -- -rf',
            'printf other-command',
        ])
        code, output, error = self.invoke('exec', command)
        data, results = self.frames(output)
        self.assertEqual((code, error), (0, ''))
        self.assertEqual(results, [dict(type='result', started=True, state='succeeded', exit_status=0, reason_code=None)])
        self.assertIn(b'other-command', data)
        for path in (plain, directory, variable, scripted):
            self.assertIn(str(path).encode(), data)
        for path in (plain, variable, scripted, option_name):
            self.assertFalse(path.exists())
            self.assertEqual((self.trash / path.name).read_text(), 'operand' if path == option_name else path.name)
        self.assertFalse(directory.exists())
        self.assertEqual((self.trash / directory.name / 'contents').read_text(), 'recoverable')
        self.assertEqual(self.invoke('exec', 'rm -f ' + q(self.root / 'missing'))[0], 0)
        self.assertNotEqual(self.invoke('exec', 'rm ' + q(self.root / 'missing'))[0], 0)
        empty_cwd = self.root / 'empty-cwd'
        empty_cwd.mkdir()
        (empty_cwd / 'keep').write_text('preserve')
        command = 'cd ' + q(empty_cwd) + '; empty=; rm "$empty"'
        self.assertNotEqual(self.invoke('exec', command)[0], 0)
        self.assertEqual((empty_cwd / 'keep').read_text(), 'preserve')
        self.assertEqual(self.invoke('exec', command.replace('rm ', 'rm -f '))[0], 0)
        self.assertEqual((empty_cwd / 'keep').read_text(), 'preserve')
        for index, operand in enumerate(('.', '..', './', 'nested/..')):
            cwd = self.root / ('dot-' + str(index)) / 'cwd'
            (cwd / 'nested').mkdir(parents=True)
            (cwd / 'keep').write_text('preserve')
            command = 'cd ' + q(cwd) + '; rm -rf ' + q(operand)
            self.assertNotEqual(self.invoke('exec', command)[0], 0)
            self.assertEqual((cwd / 'keep').read_text(), 'preserve')
        traversal = self.root / 'traversal'
        (traversal / 'other' / 'nested').mkdir(parents=True)
        (traversal / 'target').write_text('preserve')
        (traversal / 'other' / 'target').write_text('move')
        (traversal / 'link').symlink_to(traversal / 'other' / 'nested', target_is_directory=True)
        command = 'cd ' + q(traversal) + '; rm missing/../target'
        self.assertNotEqual(self.invoke('exec', command)[0], 0)
        self.assertEqual((traversal / 'target').read_text(), 'preserve')
        self.assertEqual(self.invoke('exec', command.replace('missing', 'link'))[0], 0)
        self.assertEqual((traversal / 'target').read_text(), 'preserve')
        self.assertEqual((self.trash / 'target').read_text(), 'move')
        code, output, _ = self.invoke('exec', "cat <<'TEXT'\nrm -rf is ordinary text\nTEXT")
        self.assertEqual((code, self.frames(output)[0]), (0, b'rm -rf is ordinary text\n'))

    def test_registration_failure_never_runs_the_command(self):
        root = self.start()
        children = self.root / 'exec-scopes' / self.identity / self.token / 'children'
        marker = self.root / 'must-not-exist'
        children.chmod(0o500)
        try:
            self.assertNotEqual(self.invoke('exec', 'touch ' + shlex.quote(str(marker)))[0], 0)
        finally:
            children.chmod(0o700)
        self.assertFalse(marker.exists())
        self.assertEqual(self.invoke('revoke')[0], 0)
        root.stdin.close(); root.wait(timeout=6)

    def test_revoke_and_restart_stop_descendants_without_touching_other_processes(self):
        root = self.start()
        unrelated = subprocess.Popen(['/bin/sleep', '60'])
        self.processes.append(unrelated)
        marker = self.root / 'child'
        script = 'import os, subprocess; from pathlib import Path; p = subprocess.Popen(["/bin/sleep", "60"], preexec_fn=os.setpgrp); Path(%r).write_text(str(p.pid)); p.wait()' % str(marker)
        command = shlex.join([sys.executable, '-c', script])
        execution = self.invoke('exec', command, asynchronous=True)
        wait_for(lambda: marker.exists() or execution.poll() is not None)
        self.assertTrue(marker.exists(), execution.stderr.read().decode() if execution.poll() is not None else '')
        child = int(marker.read_text())
        root.kill(); root.wait(timeout=5); root.stdin.close()
        self.assertEqual(self.invoke('revoke')[0], 0)
        wait_for(lambda: not running(child))
        self.assertIsNone(unrelated.poll())
        execution.wait(timeout=6)
        self.assertEqual(self.invoke('revoke')[0], 0)
        self.assertEqual(self.invoke('start')[2].strip(), 'EXEC_SCOPE_REVOKED')
        unrelated.terminate(); unrelated.wait(timeout=5)

    def test_finished_command_cleans_child_in_another_process_group(self):
        root = self.start()
        marker = self.root / 'background-child'
        script = 'import os, subprocess; from pathlib import Path; p = subprocess.Popen(["/bin/sleep", "60"], preexec_fn=os.setpgrp); Path(%r).write_text(str(p.pid))' % str(marker)
        self.assertEqual(self.invoke('exec', shlex.join([sys.executable, '-c', script]))[0], 0)
        child = int(marker.read_text())
        wait_for(lambda: not running(child))
        self.assertEqual(self.invoke('revoke')[0], 0)
        root.stdin.close(); root.wait(timeout=6)

    def test_heartbeat_eof_revokes_running_commands(self):
        root = self.start()
        marker = self.root / 'heartbeat-child'
        execution = self.invoke('exec', 'sleep 60 & echo $! > ' + shlex.quote(str(marker)) + '; wait', asynchronous=True)
        wait_for(lambda: marker.exists() or execution.poll() is not None)
        self.assertTrue(marker.exists())
        child = int(marker.read_text())
        root.stdin.close(); self.assertEqual(root.wait(timeout=6), 0)
        wait_for(lambda: not running(child))
        execution.wait(timeout=6)
        self.assertEqual(self.invoke('start')[2].strip(), 'EXEC_SCOPE_REVOKED')


if __name__ == '__main__':
    unittest.main()
