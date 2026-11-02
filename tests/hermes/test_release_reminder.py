"""The release's K retention notice uses real native cron persistence and fixed reminder delivery."""
import asyncio
from datetime import datetime, timedelta, timezone
from pathlib import Path
import sys
from types import SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'integrations/hermes'))
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'deploy/cloud'))
from personal_aios import cron


def test_release_notice_is_one_durable_fixed_reminder_and_reaches_the_existing_delivery(monkeypatch, tmp_path):
    from cron.jobs import get_job, list_jobs
    from hermes_constants import reset_hermes_home_override, set_hermes_home_override
    monkeypatch.delenv('PAIOS_STAGE', raising=False)
    calls, platforms = [], []
    def request(path, body):
        calls.append((path, body))
        return {'status': 'delivered'}
    provider = SimpleNamespace(_request=request)
    ctx = SimpleNamespace(register_tool=lambda *args, **kwargs: True,
        register_platform=lambda *args, **kwargs: platforms.append(args[2]),
        register_platform_handler=lambda *args, **kwargs: None)
    token = set_hermes_home_override(tmp_path)
    try:
        cron.register(ctx, provider)
        owner = {'principal_id': 'synthetic-owner', 'device_id': 'synthetic-phone'}
        at = (datetime.now(timezone.utc) + timedelta(days=30)).isoformat()
        reference, text = ['N16', 'synthetic-attempt', 'a' * 64], '请主人决定是否继续保留唯一离线备份副本；未安排删除。'
        first = cron.release_reminder(owner, reference, at, text, provider)
        second = cron.release_reminder(owner, reference, at, text, provider)
        assert first['job_id'] == second['job_id'] and len(list_jobs()) == 1
        job = get_job(first['job_id'])
        assert job['schedule']['kind'] == 'once' and job['repeat']['times'] == 1
        assert job['no_agent'] and job['script'] == 'personal-aios-reminder.py'
        assert cron.job_owner(job) == owner
        assert job['prompt'] == text and not job.get('skills')
        adapter = platforms[0].__new__(platforms[0])  # The synthetic registry does not install native Platform enums.
        # The native scheduler hands delivery the exact running attempt (execution metadata contract).
        from cron.executions import create_execution, mark_execution_running
        execution = create_execution(job['id'], source='fixture', scheduled_instant=job['next_run_at'])
        assert mark_execution_running(execution['id'])
        result = asyncio.run(adapter.send(job['deliver'].split(':', 1)[1], 'personal-aios-reminder',
            metadata={'job_id': job['id'], 'execution_id': execution['id'], 'for_failure': False}))
        assert result.success
        path, body = calls[-1]
        assert path == '/internal/hermes/scheduled-delivery'
        assert body['text'] == text and body['principal_id'] == owner['principal_id']
        with pytest.raises(ValueError, match='CONFLICT'):
            cron.release_reminder(owner, reference, at, 'a different notice', provider)
    finally:
        reset_hermes_home_override(token)


def test_sync_failure_preserves_exact_native_job_and_missing_owner_cannot_schedule(monkeypatch, tmp_path):
    from cron.jobs import list_jobs
    from hermes_constants import reset_hermes_home_override, set_hermes_home_override
    token = set_hermes_home_override(tmp_path)
    try:
        script = tmp_path / 'scripts/personal-aios-reminder.py'
        script.parent.mkdir(); script.write_text('print("personal-aios-reminder")\n')
        provider = SimpleNamespace(_request=lambda *args: (_ for _ in ()).throw(OSError('synthetic sync failure')))
        at = (datetime.now(timezone.utc) + timedelta(days=30)).isoformat()
        with pytest.raises(ValueError, match='OWNER_REQUIRED'):
            cron.release_reminder({}, ['N16'], at, 'owner decision', provider)
        assert list_jobs() == []
        owner = {'principal_id': 'synthetic-owner', 'device_id': 'synthetic-phone'}
        first = cron.release_reminder(owner, ['N16'], at, 'owner decision', provider)
        assert first['scheduled'] and first['warning']
        assert cron.release_reminder(owner, ['N16'], at, 'owner decision', provider)['job_id'] == first['job_id']
        assert len(list_jobs()) == 1
    finally:
        reset_hermes_home_override(token)


def test_release_operator_uses_configured_owner_and_fixed_retention_text(monkeypatch, tmp_path):
    from contextlib import redirect_stdout
    import io
    import json
    import personal_aios
    from cron.jobs import get_job
    from hermes_constants import reset_hermes_home_override, set_hermes_home_override
    import release_notice
    token = set_hermes_home_override(tmp_path)
    try:
        script = tmp_path / 'scripts/personal-aios-reminder.py'
        script.parent.mkdir(); script.write_text('print("personal-aios-reminder")\n')
        monkeypatch.setattr(personal_aios, 'PersonalAIOSProvider',
            lambda: SimpleNamespace(_request=lambda *args: {}))
        def run(args, **kwargs):
            output = io.StringIO()
            with redirect_stdout(output):
                exec(compile(args[-1], '<release-reminder>', 'exec'), {})
            return SimpleNamespace(stdout=output.getvalue())
        owner = {'principal_id': 'release-owner', 'device_id': 'release-phone'}
        host = SimpleNamespace(config={'owner': owner}, suffix='', release=lambda name: tmp_path,
                               runner=lambda path: run)
        value = {'schema': 'paios.rq102.k-copy-reminder.v1', 'scheduled_deletion': None,
                 'release': 'N16', 'attempt_id': 'operator-attempt', 'manifest_sha256': 'd' * 64,
                 'location': 'cold-storage:/archive/only-copy', 'manifest_destination': 'cold-storage:/archive/only-copy/attempt',
                 'fire_at': (datetime.now(timezone.utc) + timedelta(days=30)).isoformat(),
                 'principal_id': 'untrusted-caller'}
        result = release_notice.k_copy_reminder(host, value)
        job = get_job(result['job_id'])
        assert cron.job_owner(job) == owner
        assert value['location'] in job['name'] and value['manifest_sha256'] in job['name']
        assert '未安排任何删除' in job['name']
        value['scheduled_deletion'] = value['fire_at']
        with pytest.raises(ValueError, match='INVALID'):
            release_notice.k_copy_reminder(host, value)
    finally:
        reset_hermes_home_override(token)


def test_fresh_hermes_exec_imports_product_without_main_process_pythonpath(tmp_path):
    import json
    import os
    import subprocess
    import release_notice
    root = Path(__file__).resolve().parents[2]
    script = tmp_path / 'scripts/personal-aios-reminder.py'
    script.parent.mkdir(); script.write_text('print("personal-aios-reminder")\n')
    def run(args, **kwargs):
        code = args[-1].replace('/opt/paios/integrations/hermes', str(root / 'integrations/hermes')) \
            .replace('/opt/hermes', str(root / '.scratch/hermes-source')).replace('/opt/paios', str(root))
        env = {k: v for k, v in os.environ.items() if k != 'PYTHONPATH'}
        env.update(HERMES_HOME=str(tmp_path), HERMES_DISABLE_LAZY_INSTALLS='1', PYTHONDONTWRITEBYTECODE='1')
        return subprocess.run([sys.executable, '-c', code], cwd=tmp_path, env=env,
                              check=True, capture_output=True, text=True)
    host = SimpleNamespace(config={'owner': {'principal_id': 'release-owner', 'device_id': 'release-phone'}},
                           suffix='', release=lambda name: tmp_path, runner=lambda path: run)
    value = {'schema': 'paios.rq102.k-copy-reminder.v1', 'scheduled_deletion': None,
             'release': 'N16', 'attempt_id': 'fresh-exec', 'manifest_sha256': 'e' * 64,
             'location': 'cold-storage:/archive/only-copy', 'manifest_destination': 'cold-storage:/archive/only-copy/attempt',
             'fire_at': (datetime.now(timezone.utc) + timedelta(days=30)).isoformat()}
    result = release_notice.k_copy_reminder(host, value)
    assert result['scheduled'] and result['job_id']
    assert len(json.loads((tmp_path / 'cron/jobs.json').read_text())['jobs']) == 1


def test_release_replay_reports_owner_pause_without_resuming_or_duplicating(tmp_path):
    from cron.jobs import get_job, list_jobs, pause_job
    from hermes_constants import reset_hermes_home_override, set_hermes_home_override
    token = set_hermes_home_override(tmp_path)
    try:
        script = tmp_path / 'scripts/personal-aios-reminder.py'
        script.parent.mkdir(); script.write_text('print("personal-aios-reminder")\n')
        provider = SimpleNamespace(_request=lambda *args: {})
        owner = {'principal_id': 'synthetic-owner', 'device_id': 'synthetic-phone'}
        at = (datetime.now(timezone.utc) + timedelta(days=30)).isoformat()
        first = cron.release_reminder(owner, ['N16', 'paused-attempt'], at, 'owner decision', provider)
        pause_job(first['job_id'])
        replay = cron.release_reminder(owner, ['N16', 'paused-attempt'], at, 'owner decision', provider)
        assert replay['scheduled'] is False and replay['state'] == 'paused'
        assert not get_job(first['job_id'])['enabled'] and len(list_jobs(include_disabled=True)) == 1
    finally:
        reset_hermes_home_override(token)
