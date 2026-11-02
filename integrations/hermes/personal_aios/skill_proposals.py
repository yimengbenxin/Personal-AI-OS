"""Source-owned immutable product skill release candidates."""
import difflib
import json
from pathlib import Path
from uuid import uuid4
from hermes_constants import get_hermes_home


def product_skill(name):
    from hermes_cli.plugins import get_plugin_manager
    if not isinstance(name, str) or not name.startswith("personal_aios:"):
        return None
    path = get_plugin_manager().find_plugin_skill(name)
    return path.parent if path else None


def propose(operations):
    """Return None for local learning; compose product edits without writing any skill tree."""
    from tools import skill_manager_tool as smt
    from tools.fuzzy_match import fuzzy_find_and_replace
    from tools.skill_provenance import get_current_write_origin
    targets = [product_skill(op['name']) for op in operations]
    for op, target in zip(operations, targets):
        if op['action'] == 'create':
            fm, _ = smt._parse_frontmatter(op.get('content') or '')
            if target or product_skill(str(fm.get('name', op['name']))):
                return smt._err(f"Product skill '{op['name']}' already exists; improve it through self-release.")
    if not any(targets):
        return None
    if not all(targets):
        return smt._err('Submit product release proposals separately from local skill changes.')
    before, after = {}, {}
    for op, target in zip(operations, targets):
        action, name = op['action'], op['name']
        if error := smt._op_shape_error(action, op):
            return smt._err(error)
        if action not in {'edit', 'patch', 'write_file', 'remove_file'}:
            return smt._err('Product skills are read-only; propose an edit or patch through self-release.')
        label = 'SKILL.md' if action == 'edit' or op.get('content') else op.get('file_path') or 'SKILL.md'
        path, error = smt._resolve_supporting_file(target, label)
        if error:
            return error
        if path.exists():
            if error := smt._background_review_read_before_write_guard(name, path, action, label):
                return error
        if path not in before:
            before[path] = path.read_text() if path.exists() else None
            after[path] = before[path]
        text = after[path]
        if action == 'patch' and not op.get('content'):
            if text is None:
                return smt._err(f'File not found: {label}')
            text, _, _, error = fuzzy_find_and_replace(text, op['old_string'], op['new_string'], op.get('replace_all', False))
            if error:
                return smt._err(error)
        else:
            text = {'edit': op.get('content'), 'patch': op.get('content'),
                    'write_file': op.get('file_content'), 'remove_file': None}[action]
        if text is not None:
            if error := (smt._validate_content_size(text, label) or
                         (label == 'SKILL.md' and smt._validate_frontmatter(text))):
                return smt._err(error)
        after[path] = text
    plugin = (get_hermes_home() / 'plugins/personal_aios').resolve()
    diff = []
    for path, original in before.items():
        relative = 'integrations/hermes/personal_aios/' + path.resolve().relative_to(plugin).as_posix()
        diff.extend(difflib.unified_diff((original or '').splitlines(True), (after[path] or '').splitlines(True),
                    fromfile='a/' + relative if original is not None else '/dev/null',
                    tofile='b/' + relative if after[path] is not None else '/dev/null'))
    if not diff:
        return smt._err('Product skill proposal contains no change.')
    request_id = uuid4().hex[:12]
    workspace = get_hermes_home() / 'release-workspace/skill-proposals'
    workspace.mkdir(parents=True, exist_ok=True)
    partial = workspace / ('.' + request_id)
    partial.mkdir()
    patch = ''.join(line if line.endswith('\n') else line + '\n\\ No newline at end of file\n' for line in diff)
    (partial / 'candidate.patch').write_text(patch)
    (partial / 'reason.json').write_text(json.dumps({'reason': 'product_skill_improvement',
        'origin': get_current_write_origin(), 'skills': sorted({op['name'] for op in operations}),
        'actions': [op['action'] for op in operations]}, ensure_ascii=False) + '\n')
    candidate = workspace / request_id
    partial.rename(candidate)
    return {'success': True, 'release_candidate': str(candidate / 'candidate.patch'), 'patch': patch, 'applied': False,
            'message': '已保存产品技能改进候选，请将补丁正文交给 repair，按 self-release 测试、预发后发布。'}
