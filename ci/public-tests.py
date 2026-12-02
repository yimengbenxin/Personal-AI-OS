#!/usr/bin/env python3
"""Run the public server suites with an explicit, reviewable prerequisite inventory."""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'deploy/cloud'))
import suite_list  # noqa: E402  the one list of suites, omissions and unrun files


def test_environment(temp_root, suite):
    env = dict(os.environ)
    source = ROOT / '.scratch/hermes-source'
    hermes_python = ROOT / '.scratch/hermes-venv/bin/python'
    phone_locks = ROOT / '.scratch/phone-locks'
    phone_locks.mkdir(parents=True, exist_ok=True)
    env.update(PYTHONDONTWRITEBYTECODE='1', HERMES_DISABLE_LAZY_INSTALLS='1',
               GIT_CEILING_DIRECTORIES=str(ROOT.parent),
               NODE_COMPILE_CACHE=str(ROOT / '.scratch/node-compile-cache'),
               PYTHONPATH=os.pathsep.join([str(source), str(ROOT)]),
               HERMES_HOME=str(temp_root / 'test-home'), TMPDIR=str(temp_root),
               HERMES_SOURCE=str(source), HERMES_NATIVE_SOURCE=str(source),
               PAIOS_HERMES_UPSTREAM_SOURCE=str(source), PAIOS_NATIVE_CONTRACT_SOURCE_ROOT=str(source),
               PAIOS_NATIVE_SOURCE_TEST_ROOT=str(source), PAIOS_HERMES_REBUILD_DIR=str(source),
               PAIOS_NATIVE_TEST_PYTHON=str(hermes_python), PAIOS_HERMES_PYTHON=str(hermes_python),
               PAIOS_VISION_PYTHON=env.get('PAIOS_VISION_PYTHON', str(hermes_python)),
               PAIOS_PHONE_LOCK_DIR=str(phone_locks),
               PAIOS_MODEL_ROOT=str(ROOT / '.scratch/no-model-assets'))
    if suite in ('integration', 'executor'):
        env['PAIOS_EXECUTOR_PYTHON'] = str(ROOT / '.scratch/executor-venv/bin/python')
    return env


def main():
    suites = suite_list.load()['suites']
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('suite', choices=[*suites, 'all', 'list'])
    args = parser.parse_args()
    if args.suite == 'list':
        print(json.dumps(suite_list.load(), ensure_ascii=False, indent=2))
        return 0
    failed = 0
    for name in suites if args.suite == 'all' else [args.suite]:
        if 'needs' in suites[name] and args.suite == 'all':
            print(f'NOT RUN {name}: needs {", ".join(suites[name]["needs"])}', flush=True)
            continue
        # Runtime and pytest scratch data must stay outside the protected source tree.
        with tempfile.TemporaryDirectory(prefix='paios-public-ci-') as folder:
            failed |= bool(run_suite(name, test_environment(Path(folder), name)))
    return failed


def run_suite(name, env):
    suite = suite_list.load()['suites'][name]
    package = ROOT / suite['dir']
    omissions = suite.get('omissions', {})
    files = [str((ROOT / p).relative_to(package)) for p in suite_list.files(ROOT, name)]
    for omitted, reason in omissions.items():
        print(f'OMITTED {omitted}: {reason}', flush=True)
    if suite['runner'] == 'node':
        command = ['node', '--test', '--test-concurrency=1', '--test-reporter=spec', *suite.get('node_args', [])]
        if omissions:
            command.append('--test-skip-pattern=' + '|'.join('^' + re.escape(n) + '$' for n in omissions))
        return subprocess.run([*command, *files], cwd=package, env=env).returncode
    if suite['runner'] == 'pytest':
        command = [env['PAIOS_HERMES_PYTHON'], '-m', 'pytest', '-q', '-p', 'no:cacheprovider', *suite.get('pytest_args', []),
                   *['--deselect=' + n for n in omissions], *files]
        return subprocess.run(command, cwd=package, env=env).returncode
    python = ROOT / '.scratch/executor-venv/bin/python'
    files = [f for f in files if Path(f).stem not in omissions]
    return subprocess.run([str(python), '-m', 'unittest', *files], cwd=package, env=env).returncode


if __name__ == '__main__':
    sys.exit(main())
