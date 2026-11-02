import sys

import pytest


@pytest.fixture(autouse=True)
def native_request_context():
    """Keep profile and usage contexts inside each in-process native fixture."""
    from hermes_constants import reset_hermes_home_override, set_hermes_home_override
    home = set_hermes_home_override(None)
    try:
        yield
    finally:
        reset_hermes_home_override(home)
        usage = sys.modules.get('agent.model_usage')
        if usage is not None:
            usage.usage_context.set(('', ''))
            usage.provider_context.set(None)
