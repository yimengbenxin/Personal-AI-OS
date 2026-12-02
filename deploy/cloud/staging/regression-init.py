#!/command/with-contenv /opt/hermes/.venv/bin/python
"""Attach the regression query to the existing staging fake phone after cloud init."""
import json
import os
from pathlib import Path
import sys

sys.path.insert(0, '/opt/paios')
import yaml

if os.environ.get('PAIOS_STAGE') != 'staging':
    raise SystemExit('Regression fixtures require staging')
if os.environ.get('PAIOS_PHONE_PROVIDER') == 'off':
    raise SystemExit(0)
path = Path(os.environ['HERMES_HOME']) / 'config.yaml'
config = yaml.safe_load(path.read_text())
phone = config['mcp_servers']['phone']
if phone['args'] not in (['/opt/paios/integrations/hermes/personal_aios/staging/fake_phone.py'],
                         ['/opt/paios/capability/packages/phone/fake/server.py']):
    raise SystemExit('Expected the existing staging fake phone')
phone['args'] = ['/stage-kit/regression_effects.py', '--fixture-config', '/stage-private/effects.json', *phone['args']]
path.write_text(yaml.safe_dump(config, allow_unicode=True, sort_keys=False))
aliases = path.parent / 'channel_aliases.json'
contacts = json.loads(aliases.read_text()) if aliases.exists() else {}
contacts.setdefault('wechat', {})['regression-fixture'] = 'regression-fixture'
aliases.write_text(json.dumps(contacts, ensure_ascii=False))
