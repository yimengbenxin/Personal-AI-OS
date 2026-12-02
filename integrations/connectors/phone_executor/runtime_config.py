"""Keep image-owned Mobilerun assets separate from writable executor state."""
from pathlib import Path

import yaml
from mobilerun.config_manager import ConfigLoader


class ExecutorConfigLoader(ConfigLoader):
    @classmethod
    def _load_user_config(cls, path):
        config = super()._load_user_config(path)
        # Same file and migration authority; this executor-only key is not a model parameter.
        values = yaml.safe_load(Path(path).read_text())
        for name in ('executor_batch_steps', 'executor_route_replay'):
            enabled = values.get(name, False)
            if type(enabled) is not bool:
                raise ValueError(f'{name} must be a YAML boolean')
            setattr(config, name, enabled)
        if config.executor_batch_steps and config.agent.reasoning:
            raise ValueError('executor_batch_steps requires the existing action mode (reasoning: false)')
        if config.executor_route_replay and not config.executor_batch_steps:
            raise ValueError('executor_route_replay requires executor_batch_steps: true')
        return config


def load_config(loader, path, state):
    config = loader.load(str(path))
    assets = Path(__file__).parent
    state = Path(state)
    for agent in (config.agent.fast_agent, config.agent.manager, config.agent.executor):
        for field in ('system_prompt', 'user_prompt'):
            value = getattr(agent, field, None)
            if value and not Path(value).is_absolute() and (assets / value).exists():
                setattr(agent, field, str(assets / value))
    cards = config.agent.app_cards
    if not Path(cards.app_cards_dir).is_absolute():
        cards.app_cards_dir = str(assets / cards.app_cards_dir)
    for owner, field in [(config.logging, 'trajectory_path'), (config.credentials, 'file_path')]:
        value = Path(getattr(owner, field))
        if not value.is_absolute():
            setattr(owner, field, str(state / value))
    return config
