# AI_NATIVE_SPEC
# role: infra
# responsibility: Load deploy/cloud/test-suites.json and resolve repository test files and unlisted test coverage for CI, PC1, and release builds.
# invariants: Uses deterministic glob matching over sorted repo trees while skipping .git, .scratch, node_modules, and __pycache__.
# forbidden: Do not silently ignore unlisted product test files or mutate test-suites.json from this reader module.
# entry_usage: Imported by release_build.py, CI runners, and completeness tests to enumerate suite files.
"""Reader of test-suites.json, the one list of product test suites.

Public CI, the PC1 runner and the release build each read it and keep only their own environment (image, interpreter,
sharding). A test file under the product that is neither in a suite nor under `not_run` fails the completeness test.
"""
import json
import os
from pathlib import Path
import re

LIST = Path(__file__).with_name('test-suites.json')
SKIPPED_DIRECTORIES = {'.git', '.scratch', 'node_modules', '__pycache__'}
TEST_FILE = re.compile(r'\.test\.(?:ts|mjs|js|tsx)$|/test_[^/]*\.py$|_test\.py$')


def load():
    return json.loads(LIST.read_text())


def glob(text):
    """`**/` spans any directories (or none), `*` stays inside one name."""
    parts = re.split(r'(\*\*/|\*\*|\*)', text)
    return re.compile(''.join({'**/': '(?:.*/)?', '**': '.*', '*': '[^/]*'}.get(p) or re.escape(p) for p in parts) + r'\Z')


def tree(root):
    found = []
    for folder, names, files in os.walk(root):
        names[:] = [n for n in names if n not in SKIPPED_DIRECTORIES]
        found += [(Path(folder) / f).relative_to(root).as_posix() for f in files]
    return sorted(found)


def files(root, name, paths=None):
    """Repo-relative test files of one suite."""
    suite = load()['suites'][name]
    base = suite['dir'] + '/' if suite['dir'] else ''
    include = [glob(base + g) for g in suite['include']]
    exclude = [glob(base + g) for g in suite.get('exclude', [])]
    return [p for p in (tree(root) if paths is None else paths)
            if any(g.match(p) for g in include) and not any(g.match(p) for g in exclude)]


def unlisted(root):
    """Test files under root that no suite runs and no not_run entry explains."""
    paths = tree(root)
    covered = {p for name in load()['suites'] for p in files(root, name, paths)}
    skipped = [glob(item['pattern']) for item in load()['not_run']]
    return [p for p in paths if TEST_FILE.search('/' + p) and p not in covered
            and not any(g.match(p) for g in skipped)]
