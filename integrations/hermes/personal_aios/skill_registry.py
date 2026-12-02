"""Register selected immutable skills and dispatch source-owned product or draft writes."""
import json
from pathlib import Path


def dispatch(args, *, draft=None, **kwargs):
    from hermes_constants import get_hermes_home
    from tools import skill_manager_tool as smt
    from tools.skill_manager_batch import _BATCH_MAX_OPS
    if __package__:
        from .skill_proposals import propose
    else:
        from skill_proposals import propose
    operations = args.get('operations')
    if operations is None:
        operations = [args]
    if (isinstance(operations, list) and 0 < len(operations) <= _BATCH_MAX_OPS
            and all(isinstance(op, dict) and op.get('action') and
                    isinstance(op.get('name') or args.get('name'), str) for op in operations)):
        operations = [{**op, 'name': op.get('name') or args.get('name')} for op in operations]
        if args.get('operations') is not None:
            from tools.skill_manager_batch import _validate_batch_ops
            from tools.registry import tool_error
            _, error = _validate_batch_ops(operations, None, tool_error)
            if error:
                return error
        created = {op['name']: smt._resolve_skill_dir(op['name'], op.get('category'))
                   for op in operations if op['action'] == 'create'}
        workshop = get_hermes_home().resolve() / 'skills/workshop'
        for op in operations:
            skill = smt._find_skill(op['name'])
            target = created.get(op['name']) or (Path(skill['path']) if skill else None)
            target = target.resolve() if target is not None else None
            if draft is not None:
                if target != draft:
                    return json.dumps(smt._err('The isolated builder owns only its requested draft.'))
            elif target is not None and target.is_relative_to(workshop):
                return json.dumps(smt._err('Workshop skills use skills_hub build, test and promote.'))
        if draft is not None:
            if __package__:
                from .workshop_builder import _apply
            else:
                from workshop_builder import _apply
            return json.dumps(_apply(args), ensure_ascii=False)
        if (result := propose(operations)) is not None:
            return json.dumps(result, ensure_ascii=False)
    return smt._skill_manage_from(args, task_id=kwargs.get('task_id'), session_id=kwargs.get('session_id'))


def register(ctx):
    from hermes_cli.config import load_config
    from tools import skill_manager_tool as smt
    from .skill_proposals import product_skill
    root = Path(__file__).parent
    selection = load_config().get('personal_aios', {}).get('skill_groups', [])
    for group in selection:
        if group not in {'errands', 'shared-skills'}:
            raise ValueError(f'Unknown product skill group: {group}')
        for path in sorted((root / group).glob('*/SKILL.md')):
            metadata, _ = smt._parse_frontmatter(path.read_text())
            ctx.register_skill(metadata['name'], path, metadata['description'], frontmatter=metadata)

    def record_read(tool_name, args, result, **kwargs):
        if tool_name != 'skill_view' or not (target := product_skill(args.get('name'))):
            return
        result = json.loads(result)
        if not result.get('success') or result.get('name') != args['name'] or result.get('is_binary'):
            return
        path, error = smt._resolve_supporting_file(target, args.get('file_path') or 'SKILL.md')
        if not error:
            from tools.skill_manager_guards import mark_background_review_skill_read
            mark_background_review_skill_read(path)

    ctx.register_tool('skill_manage', 'skills', smt.SKILL_MANAGE_SCHEMA, dispatch, override=True)
    ctx.register_hook('post_tool_call', record_read)
