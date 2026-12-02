import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'deploy/cloud'))
import suite_list  # noqa: E402


def test_every_test_file_runs_in_a_suite_or_is_listed_as_not_run():
    """A new test directory nobody registered in deploy/cloud/test-suites.json fails here, by name."""
    assert suite_list.unlisted(ROOT) == []
