"""Phone payment baselines require the same exact-candidate consent at both release gates."""
import json

import pytest

from test_release import git, repo, release, release_build, release_source, point
from test_release_ship import Production


@pytest.fixture(params=[
    'capability/packages/phone/server/payment.py',
    'capability/packages/phone/server/host.py',
    'integrations/connectors/phone_executor/server.py',
])
def payment_repo(repo, request):
    repo.payment_path = request.param
    target = repo.work / repo.payment_path
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text('# payment baseline\n')
    git(repo.work, 'add', repo.payment_path)
    git(repo.work, 'commit', '-qm', 'payment baseline')
    repo.base = git(repo.work, 'rev-parse', 'HEAD')
    git(repo.bare, 'fetch', '-q', str(repo.work), 'HEAD')
    return repo


@pytest.mark.parametrize('remove', [False, True])
def test_payment_baseline_only_changes_are_protected(payment_repo, remove):
    repo = payment_repo
    target = repo.work / repo.payment_path
    if remove:
        target.unlink()
    else:
        target.write_text('# changed payment baseline\n')
    git(repo.work, 'commit', '-qam', 'change payment baseline')
    assert release_source.protected_changes(repo.work, repo.base, 'HEAD') == [repo.payment_path]


def test_build_request_waits_for_owner_before_building_payment_change(payment_repo, tmp_path, monkeypatch):
    repo = payment_repo
    (repo.work / repo.payment_path).write_text('# changed payment baseline\n')
    git(repo.work, 'commit', '-qam', 'change payment baseline')
    request = tmp_path / 'requests/0123456789ab'
    request.mkdir(parents=True)
    (request / 'candidate.patch').write_text(git(repo.work, 'format-patch', '--binary', '--stdout', repo.base + '..HEAD') + '\n')
    (request / 'request.json').write_text(json.dumps({'request_id': request.name, 'base': repo.base}))
    old, _ = release_source.materialize(repo.bare, repo.base, repo.releases)
    point(tmp_path, 'current', old)
    host = release.Host({'stage': 'staging', 'root': str(tmp_path), 'repo': str(repo.bare),
                         'exchange': str(tmp_path / 'exchange')})
    host.state = tmp_path
    (tmp_path / 'exchange').mkdir()
    release_build.write(tmp_path / 'exchange/production.json', {'commit': repo.base})
    monkeypatch.setattr(release.release_parity, 'ensure', lambda host, lock: {'commit': repo.base})
    monkeypatch.setattr(release, 'request_notice', lambda *args, **kwargs: None)
    monkeypatch.setattr(release_source, 'materialize', lambda *args, **kwargs: pytest.fail('owner decision must precede build'))
    result = release.candidate(host, request)
    assert result['state'] == 'awaiting_owner' and not result.get('ready_for_production')
    assert result['protected_paths'] == [repo.payment_path]
    assert host.release('current') == old


def test_production_independently_waits_for_payment_baseline_consent(payment_repo, tmp_path, monkeypatch):
    repo = payment_repo
    prod = Production(tmp_path, monkeypatch, repo, change=repo.payment_path)
    monkeypatch.setattr(release.release_transfer, 'load', lambda *args: pytest.fail('owner decision must precede load'))
    assert prod.ship() == 'awaiting_owner'
    assert prod.status()['protected_paths'] == [repo.payment_path]
    assert prod.pointers() == ('old', None) and prod.package.exists()
    assert prod.started == [] and 'stop' not in prod.events
