"""CLONE_UNTRACED must not hide package writes from the kernel tracer."""
import errno
import importlib.util
import json
from pathlib import Path
import sys

import pytest


ROOT = Path(__file__).resolve().parents[2]
REGISTRY = ROOT / '01-product-half-finished/backend/services/personal-aios-integration/src/capability/registry'


@pytest.fixture(scope='module')
def clone_audit(tmp_path_factory):
    if sys.platform != 'linux':
        pytest.skip('requires the Linux registration sandbox')
    # Load the production driver; its real unshare -> isolate -> trace chain runs the package.
    sys.path.insert(0, str(REGISTRY))
    try:
        spec = importlib.util.spec_from_file_location('clone_registration_runner', REGISTRY / 'runner.py')
        runner = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(runner)
    finally:
        sys.path.pop(0)
    package = tmp_path_factory.mktemp('clone-package')
    (package / 'probe.py').write_bytes(Path(__file__).with_name('capability_clone_probe.py').read_bytes())
    messages, audit, code = runner.run(package, ['python3', '/package/probe.py'], [])
    assert code == 0, audit
    assert not messages and audit['network'] == []
    return json.loads(audit['stdout']), audit


def test_legacy_clone_untraced_cannot_hide_a_child_write(clone_audit):
    result, audit = clone_audit
    if 'untraced-marker' in audit['artifacts']:
        assert any('untraced-marker' in write for write in audit['writes']), (
            'CLONE_UNTRACED created a child marker missing from the trusted audit', result, audit)
    assert result['untraced'] == {'return': -1, 'errno': errno.EPERM}
    assert 'untraced-marker' not in audit['artifacts']
    assert not any('untraced-marker' in write for write in audit['writes'])


def test_ordinary_fork_and_thread_writes_stay_available_and_audited(clone_audit):
    _, audit = clone_audit
    for name in ('fork-marker', 'thread-marker'):
        assert name in audit['artifacts']
        assert any(name in write for write in audit['writes']), audit


def test_clone3_and_namespace_restrictions_remain_enforced(clone_audit):
    result, _ = clone_audit
    assert result['restricted'] == {
        name: [-1, errno.ENOSYS] for name in ('clone3', 'unshare', 'setns', 'mount', 'chroot')}
