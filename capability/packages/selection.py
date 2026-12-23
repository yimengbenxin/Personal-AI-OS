# AI_NATIVE_SPEC
# role: infra
# responsibility: Determine the active capability package list from explicit selection config plus credentialed dedicated-host image packages.
# invariants: Inspects plugin.json and mcp.json deterministically in sorted order and auto-includes dedicated credentialed packages only when all required secrets resolve.
# forbidden: Do not enable dedicated packages with missing secrets or mutate plugin manifests during selection.
# entry_usage: Imported by capability/packages/load.py and capability wiring tests to compute enabled package names.
"""Select the explicitly enabled packages and available credentialed image packages."""
import json

from capability.packages.secrets import resolve


def credentialed(root):
    packages = {}
    for directory in sorted((root / 'capability/packages').iterdir()):
        manifest_path = directory / 'plugin.json'
        if not manifest_path.is_file():
            continue
        cap = json.loads(manifest_path.read_text())['extensions']['ai.yimi.capability']
        secrets = [item['name'] for item in cap['secrets']]
        if cap['runtime']['host'] != 'dedicated' or not secrets:
            continue
        definition = json.loads((directory / 'mcp.json').read_text())['mcpServers'][cap['runtime']['server']]
        if not (set(secrets) <= set(definition.get('env', {})) or cap['maintainer'] == 'yimi'):
            continue
        packages[directory.name] = secrets
    return packages


def selected(root, selection, secrets_dir):
    names = list(selection.get('enabled', []))
    for name, secrets in credentialed(root).items():
        if name not in names and resolve(secrets, secrets_dir) is not None:
            names.append(name)
    return names
