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
