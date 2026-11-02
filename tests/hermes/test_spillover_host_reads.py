"""Spilled owner results remain readable without the workshop seeing their bytes."""
import json
from pathlib import Path
from unittest.mock import MagicMock

import pytest

import tools.file_tools  # registers the real read/search handlers
from tools.registry import registry
from tools.tool_result_storage import (
    extract_persisted_path, get_spillover_dir, maybe_persist_tool_result,
)


@pytest.fixture(autouse=True)
def archive_plugin(monkeypatch, tmp_path):
    from hermes_cli import plugins
    from integrations.hermes.personal_aios import spillover
    from hermes_constants import set_hermes_home_override, reset_hermes_home_override
    monkeypatch.setenv('HERMES_HOME', str(tmp_path))
    (tmp_path / 'config.yaml').write_text('plugins:\n  entries:\n    archive-test:\n      allow_tool_override: true\n')
    token = set_hermes_home_override(tmp_path)
    manager = plugins.PluginManager()
    manifest = plugins.PluginManifest(name='archive-test', key='archive-test', source='user', path=str(tmp_path))
    spillover.register(plugins.PluginContext(manifest, manager))
    try:
        yield spillover
    finally:
        manager.unload()
        reset_hermes_home_override(token)


def dispatch(name, args, **kwargs):
    return registry.dispatch(name, args, **kwargs)


def test_native_file_tools_are_identical_to_the_locked_upstream():
    import subprocess
    source = Path(tools.file_tools.__file__).resolve().parents[1]
    lock = Path(__file__).resolve().parents[2] / 'integrations/hermes/personal_aios/producer.lock.json'
    commit = json.loads(lock.read_text())['upstream']['commit']
    upstream = subprocess.check_output(['git', '-C', str(source), 'show', commit + ':tools/file_tools.py'])
    assert (source / 'tools/file_tools.py').read_bytes() == upstream
    assert registry.get_entry('read_file').dynamic_schema_overrides is tools.file_tools._read_file_schema_overrides
    assert all(registry.get_max_result_size(name) == 100000 for name in ('read_file', 'search_files'))


@pytest.mark.parametrize('unlink_during_read', [False, True])
def test_expired_archive_retains_native_error_contract_without_the_kernel_route(
        monkeypatch, tmp_path, archive_plugin, unlink_during_read):
    monkeypatch.setenv('HERMES_HOME', str(tmp_path / 'owner'))
    path = Path(extract_persisted_path(maybe_persist_tool_result('saved result', 'read', 'expired', threshold=0)))
    if unlink_during_read:
        rows = archive_plugin.SpilloverFileOperations._display_rows
        def remove_after_read(filename, width):
            yield from rows(filename, width)
            path.unlink()
        monkeypatch.setattr(archive_plugin.SpilloverFileOperations, '_display_rows', staticmethod(remove_after_read))
    else:
        path.unlink()
    remote = MagicMock(side_effect=AssertionError('an expired host archive cannot reach the workshop'))
    monkeypatch.setattr(tools.file_tools, '_get_file_ops', remote)
    result = json.loads(dispatch('read_file', {'path': str(path)}))
    assert result['error'] == f'File not found: {path}'
    assert result['expired'] is True and 'already have taken effect' in result['hint']
    remote.assert_not_called()


def test_host_io_failure_surfaces_without_backend_fallthrough(monkeypatch, tmp_path, archive_plugin):
    monkeypatch.setenv('HERMES_HOME', str(tmp_path / 'owner'))
    path = extract_persisted_path(maybe_persist_tool_result('saved result', 'read', 'unreadable', threshold=0))
    def unreadable(*args):
        raise PermissionError('synthetic host read refused')
    monkeypatch.setattr(archive_plugin.SpilloverFileOperations, 'read_file', unreadable)
    remote = MagicMock(side_effect=AssertionError('source error cannot select the workshop'))
    monkeypatch.setattr(tools.file_tools, '_get_file_ops', remote)
    assert json.loads(dispatch('read_file', {'path': path}))['error'] == 'synthetic host read refused'
    remote.assert_not_called()


def test_host_archive_reuses_native_character_budget_and_read_dedup(monkeypatch, tmp_path):
    monkeypatch.setenv('HERMES_HOME', str(tmp_path / 'owner'))
    path = extract_persisted_path(maybe_persist_tool_result(('archive ' * 200 + '\n') * 200,
        'read', 'budget', threshold=0))
    args = {'path': path, 'limit': 2000}
    first = json.loads(dispatch('read_file', args, task_id='archive-budget'))
    assert first['truncated_by'] == 'bytes' and first['next_offset'] > 1
    assert len(first['content']) <= tools.file_tools._get_max_read_chars()
    repeated = json.loads(dispatch('read_file', args, task_id='archive-budget'))
    assert repeated['status'] == 'unchanged'


@pytest.mark.parametrize("persist_before_terminal,isolated", [(False, False), (True, False), (False, True)])
def test_remote_spill_can_be_paged_and_searched_without_transfer(monkeypatch, tmp_path,
                                                              persist_before_terminal, isolated):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path / "owner"))
    env = MagicMock(isolated=isolated)
    env.execute.side_effect = AssertionError("owner spill must never reach workshop")
    content = "".join(f"owner-result-{i:05d}\n" for i in range(12000))
    message = maybe_persist_tool_result(content, "web_fetch", "large_web",
                                        env=None if persist_before_terminal else env, threshold=30000)
    path = extract_persisted_path(message)
    assert path == str(get_spillover_dir() / "large_web.txt")
    assert Path(path).read_text() == content

    # A terminal that starts later is just as remote. Host reads must not create/use it.
    from tools.file_operations_common import ReadResult, SearchResult
    remote_ops = MagicMock(env=env)
    remote_ops.read_file.return_value = ReadResult(error=f"File not found: {path}")
    remote_ops.search.return_value = SearchResult(error=f"Path not found: {path}")
    get_remote_ops = MagicMock(return_value=remote_ops)
    monkeypatch.setattr(tools.file_tools, "_get_file_ops", get_remote_ops)
    for offset in (1, 7000):
        page = json.loads(dispatch("read_file", {"path": path, "offset": offset, "limit": 2},
                                            task_id=f"spill-{offset}"))
        assert not page.get("error"), page
        assert f"owner-result-{offset - 1:05d}" in page["content"]
        assert f"owner-result-{offset:05d}" in page["content"]
        assert f"owner-result-{offset + 1:05d}" not in page["content"]
    for search_path in (path, str(get_spillover_dir())):
        hits = json.loads(dispatch("search_files", {
            "path": search_path, "pattern": "owner-result-07000", "limit": 2}, task_id="spill-search"))
        assert not hits.get("error"), hits
        assert "owner-result-07000" in json.dumps(hits)
    assert "execute_code" not in message
    get_remote_ops.assert_not_called()
    env.execute.assert_not_called()
    env._sync_manager.sync.assert_not_called()

    from hermes_constants import get_hermes_home
    from workshop_sync_fixture import sync_workshop
    home = get_hermes_home()
    for relative, body in [('skills/workshop/fixture/SKILL.md', 'Reusable workshop procedure'),
                           ('skills/private/SKILL.md', 'owner-skill-sentinel'),
                           ('credentials/token.json', 'credential-sentinel')]:
        target = home / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(body)
    # The platform workshop uploader owns transfer selection. Native generic
    # backends retain their upstream cache/credential synchronization contract.
    assert sync_workshop() == {'workshop/fixture/SKILL.md': b'Reusable workshop procedure'}


def test_host_read_route_does_not_open_other_paths_or_write_spills(monkeypatch, tmp_path):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path / "owner"))
    root = get_spillover_dir()
    root.mkdir(parents=True)
    outside = tmp_path / "outside.txt"
    outside.write_text("private outside spillover")
    (root / "escape.txt").symlink_to(outside)
    sibling = root.with_name("spillover-other")
    sibling.mkdir()
    remote = MagicMock(side_effect=RuntimeError("remote backend only"))
    monkeypatch.setattr(tools.file_tools, "_get_file_ops", remote)
    for path in (outside, root / "escape.txt", root / ".." / outside.name, sibling):
        for name, args in (("read_file", {}), ("search_files", {"pattern": "private"})):
            result = json.loads(dispatch(name, {"path": str(path), **args}, task_id="spill-boundary"))
            assert "remote backend only" in result["error"]
    spill = root / "result.txt"
    spill.write_text("original result")
    result = json.loads(dispatch("write_file", {"path": str(spill), "content": "overwrite"}))
    assert result.get("error")
    assert "read-only" in result["error"]
    assert spill.read_text() == "original result"
    result = json.loads(dispatch("patch", {
        "path": str(spill), "old_string": "original", "new_string": "changed"}))
    assert "read-only" in result["error"]
    assert spill.read_text() == "original result"


@pytest.mark.parametrize("engine", ["rg", "grep"])
def test_single_line_spill_is_readable_beyond_the_normal_line_clamp(monkeypatch, tmp_path, engine):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path / "owner"))
    if engine == "grep":
        from tools.file_operations import ShellFileOperations
        has_command = ShellFileOperations._has_command
        monkeypatch.setattr(ShellFileOperations, "_has_command",
                            lambda self, name: False if name == "rg" else has_command(self, name))
    content = "x" * 6000 + "middle-of-single-line" + "y" * 60000
    message = maybe_persist_tool_result(content, "tool_call", "single-line", threshold=30000)
    path = extract_persisted_path(message)
    remote = MagicMock(side_effect=RuntimeError("workshop cannot see spillover"))
    monkeypatch.setattr(tools.file_tools, "_get_file_ops", remote)
    page = json.loads(dispatch("read_file", {"path": path, "offset": 4, "limit": 1},
                                        task_id="single-line"))
    assert "middle-of-single-line" in page["content"]
    assert page["truncated"]
    tail = json.loads(dispatch("read_file", {"path": path, "offset": page["total_lines"], "limit": 1},
                                        task_id="single-line-tail"))
    assert "y" in tail["content"]
    assert not tail["truncated"]
    for search_path in (path, str(Path(path).parent)):
        hits = json.loads(dispatch("search_files", {
            "path": search_path, "pattern": "middle-of-single-line"}, task_id="single-line-search"))
        match = hits["matches"][0]
        assert match["path"] == path
        assert match["line"] == 4
        found = json.loads(dispatch("read_file", {
            "path": match["path"], "offset": match["line"], "limit": 1}, task_id=str(search_path)))
        assert "middle-of-single-line" in found["content"]
    assert Path(path).read_text() == content
    remote.assert_not_called()

    # A match crossing a display-row boundary must retain its real location.
    unicode_content = "依" * 1995 + "cross-boundary-needle" + "米" * 60000
    crossing = extract_persisted_path(maybe_persist_tool_result(
        unicode_content, "tool_call", "crossing", threshold=30000))
    hits = json.loads(dispatch("search_files", {
        "path": crossing, "pattern": "cross-boundary-needle"}, task_id="crossing"))
    assert hits["matches"][0]["line"] == 1
    assert hits["matches"][0]["content"] == "cross-boundary-needle"

    context_path = extract_persisted_path(maybe_persist_tool_result(
        "before\n\nneedle\nafter\n", "tool_call", "with-context", threshold=0))
    hits = json.loads(dispatch("search_files", {
        "path": context_path, "pattern": "needle", "context": 1}, task_id="context"))
    assert [(match["line"], match["content"]) for match in hits["matches"]] == [
        (2, ""), (3, "needle"), (4, "after")]
    numeric_context = extract_persisted_path(maybe_persist_tool_result(
        "needle\n123-after\n", "tool_call", "numeric-context", threshold=0))
    hits = json.loads(dispatch("search_files", {
        "path": numeric_context, "pattern": "needle", "context": 1}, task_id="numeric-context"))
    assert [(match["path"], match["line"], match["content"]) for match in hits["matches"]] == [
        (numeric_context, 1, "needle"), (numeric_context, 2, "123-after")]
    separator = extract_persisted_path(maybe_persist_tool_result(
        "before\u2028needle\n", "tool_call", "unicode-separator", threshold=0))
    hits = json.loads(dispatch("search_files", {
        "path": separator, "pattern": ".*needle"}, task_id="unicode-separator"))
    assert hits["matches"][0]["content"] == "before\u2028needle"
