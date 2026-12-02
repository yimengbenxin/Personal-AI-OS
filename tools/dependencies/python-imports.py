import ast
import json
import plistlib
import re
import sys
from pathlib import Path

root = Path(sys.argv[1])
files = json.load(sys.stdin)
imports = []
schemes = {}
for file in files:
    if file.endswith('/Info.plist'):
        with (root / file).open('rb') as source:
            for kind in plistlib.load(source).get('CFBundleURLTypes', []):
                for scheme in kind.get('CFBundleURLSchemes', []):
                    schemes.setdefault(scheme.lower(), []).append(file)


def resolve(base, name):
    path = base.joinpath(*name.split('.')) if name else base
    for candidate in (path.with_suffix('.py'), path / '__init__.py', path):
        if candidate.exists():
            return candidate.relative_to(root).as_posix()
    return None


for file in (file for file in files if file.endswith('.py')):
    path = root / file
    tree = ast.parse(path.read_text(encoding='utf-8'), filename=file)
    parents = {child: node for node in ast.walk(tree) for child in ast.iter_child_nodes(node)}
    used = {node.name: {child.id for child in ast.walk(node) if isinstance(child, ast.Name) and isinstance(child.ctx, ast.Load)}
            for node in tree.body if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef))}
    aliases = {alias.asname or alias.name for node in ast.walk(tree) if isinstance(node, ast.ImportFrom) and node.module == 'importlib' for alias in node.names if alias.name == 'import_module'}
    libraries = {alias.asname or alias.name for node in ast.walk(tree) if isinstance(node, ast.Import) for alias in node.names if alias.name == 'importlib'}
    for node in ast.walk(tree):
        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            endpoint = re.search(r'/v1/(?:paios|runs)(?:[/?#]|$)', node.value)
            if endpoint:
                imports.append({'source': file, 'line': node.lineno, 'specifier': endpoint.group(), 'target': None, 'endpoint': True})
            for match in re.finditer(r'\b([a-z][a-z0-9+.-]*)://', node.value, re.I):
                for target in schemes.get(match.group(1).lower(), []):
                    imports.append({'source': file, 'line': node.lineno, 'specifier': match.group(), 'target': target, 'url_scheme': True})
        if isinstance(node, ast.Import):
            names = [(alias.name, 0, [], alias.asname or alias.name) for alias in node.names]
        elif isinstance(node, ast.ImportFrom):
            names = [(node.module or '', node.level, node.names, ','.join(sorted(alias.name + (' as ' + alias.asname if alias.asname else '') for alias in node.names)))]
        elif isinstance(node, ast.Call) and node.args and (
                isinstance(node.func, ast.Name) and node.func.id in aliases | {'__import__'} or
                isinstance(node.func, ast.Attribute) and isinstance(node.func.value, ast.Name) and
                node.func.value.id in libraries and node.func.attr == 'import_module'):
            if isinstance(node.args[0], ast.Constant) and isinstance(node.args[0].value, str) and not node.args[0].value.startswith('.'):
                names = [(node.args[0].value, 0, [], '')]
            else:
                imports.append({'source': file, 'line': node.lineno, 'specifier': '<dynamic Python import>', 'target': None, 'binding': ast.unparse(node), 'dynamic': True})
                continue
        else:
            continue
        for name, level, members, binding in names:
            bases = [path.parent]
            if level:
                bases = [path.parent.parents[level - 2] if level > 1 else path.parent]
            else:
                bases += [root, root / 'integrations/hermes', root / 'capability/sdk/python']
            target = next((found for base in bases if (found := resolve(base, name)) is not None), None)
            symbols = None
            if isinstance(node, ast.ImportFrom):
                symbols = [[alias.name, alias.asname or alias.name] for alias in node.names]
            elif isinstance(node, ast.Import):
                alias = next(alias for alias in node.names if alias.name == name)
                symbols = [['*', alias.asname or alias.name.split('.')[0]]]
            scope = node
            while scope in parents and not isinstance(scope, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Module)):
                scope = parents[scope]
            reexports = lambda bindings: bindings + [[name, exported] for name, local in bindings for exported, names in used.items() if local in names]
            extra = {'symbols': symbols, **({'reexports': reexports(symbols)} if isinstance(scope, ast.Module) else {})} if symbols else {}
            imports.append({'source': file, 'line': node.lineno, 'specifier': '.' * level + name, 'target': target, 'binding': binding, 'ref_token': name or '.' * level, **extra})
            if target:
                for member in members:
                    found = next((result for base in bases if (result := resolve(base, '.'.join(filter(None, (name, member.name))))) is not None), None)
                    if found:
                        symbols = [['*', member.asname or member.name]]
                        extra = {'symbols': symbols, **({'reexports': reexports(symbols)} if isinstance(scope, ast.Module) else {})}
                        imports.append({'source': file, 'line': node.lineno, 'specifier': '.' * level + '.'.join(filter(None, (name, member.name))), 'target': found, 'binding': binding, 'ref_token': name or '.' * level, **extra})
print(json.dumps({'imports': imports, 'schemes': schemes}))
