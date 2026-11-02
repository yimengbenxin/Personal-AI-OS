"""Resolve sends from the native channel directory, not model-written effect metadata."""
import unicodedata
import json
from pathlib import Path

_RULES = json.loads((Path(__file__).resolve().parents[3] / 'capability/contracts/send-recipient-normalization.v1.json').read_text())


def wechat_name(value):
    return ''.join(char for char in unicodedata.normalize('NFC', value)
                   if not any(lo <= ord(char) <= hi for lo, hi in _RULES['decoration_ranges']))


def _wechat_matches(reference, directory):
    value = reference.strip()
    for prefix in ('wechat:', 'weixin:'):
        if value.lower().startswith(prefix):
            value = value[len(prefix):].strip()
            break
    rows = directory.get('platforms', {}).get('wechat', directory.get('platforms', {}).get('weixin', []))
    explicit = value.removeprefix('id:')
    by_id = [row for row in rows if row.get('id') == explicit]
    matches = by_id or [row for row in rows if wechat_name(row['name']) == wechat_name(value.removeprefix('name:'))]
    return value, rows, matches, bool(by_id)


def wechat_recipient(reference, directory):
    _, rows, matches, _ = _wechat_matches(reference, directory)
    if len(matches) != 1:
        raise ValueError('SEND_RECIPIENT_AMBIGUOUS' if matches else 'SEND_RECIPIENT_UNRESOLVED')
    row = matches[0]
    name = wechat_name(row['name'])
    if not name and not row.get('id'):
        raise ValueError('SEND_RECIPIENT_UNRESOLVED')
    unique = sum(wechat_name(other['name']) == name for other in rows) == 1
    legacy = ([f"wechat:{row['id']}"] if row.get('id') else [])
    if unique:
        legacy += [f"wechat:{row['name']}", f'wechat:{name}']
    return {'target': 'wechat:' + ('id:' + row['id'] if row.get('id') else 'name:' + name),
            'legacy_recipients': list(dict.fromkeys(legacy))}


def prepare_wechat(args):
    from gateway.channel_directory import load_directory
    identity = wechat_recipient(args.get('recipient', ''), load_directory())
    # Execution receives the resolved address too; a forged recipient/effect cannot select another consent.
    pinned = {key: value for key, value in args.items() if key not in {'effect', 'task_type'}}
    return {'args': {**pinned, 'recipient': identity['target']}, 'consent': identity}


def prepare_wechat_send(args, observation=None):
    """Owner-selected title policy for structured Mac sends; legacy/phone migration stays strict."""
    from gateway.channel_directory import load_directory
    directory = load_directory()
    reference, _, matches, by_id = _wechat_matches(args.get('recipient', ''), directory)
    if (by_id and len(matches) > 1) or (reference.startswith('id:') and not by_id):
        raise ValueError('SEND_RECIPIENT_UNRESOLVED')
    name = matches[0]['name'] if len(matches) == 1 else reference.removeprefix('name:')
    if not wechat_name(name) or name == '搜索':
        raise ValueError('SEND_RECIPIENT_UNRESOLVED')
    # The native directory includes aliases and discovered sessions, not a complete contact list.
    # ax-read is a current visible observation, but cannot establish completeness either.
    observed = observation() if observation else None
    unique = False
    source = 'directory' if matches else 'mac-contact-search-unverified'
    target = (wechat_recipient(args['recipient'], directory)['target'] if len(matches) == 1
              else 'wechat:name:' + wechat_name(name))
    identity = {'target': target, 'legacy_recipients': []}
    reason = f'微信显示名「{name}」唯一性未核实，按重名处理：缓存目录及主人别名不证明联系人列表完整，'
    reason += ('Mac 联系人搜索结果未证明完整且唯一' if observed and observed.get('returncode') == 0
               else 'Mac 联系人搜索结果不可用') + '；本次单独确认，不复用任何先前授权。'
    pinned = {key: value for key, value in args.items() if key not in {'effect', 'task_type'}}
    return {'args': {**pinned, 'recipient': identity['target'],
                     'chat_identity': {'display_name': name, 'unique': unique, 'source': source}},
            'consent': {**identity, 'display_name': name, 'force_once': not unique, 'confirmation_reason': reason}}


def message_kind(args):
    action = args.get('action', 'send')
    if action in {'react', 'unreact'}:
        return action
    if action != 'send':
        raise ValueError('SEND_KIND_UNRESOLVED')
    from gateway.platforms.base import BasePlatformAdapter
    media, _ = BasePlatformAdapter.extract_media(args.get('message', ''))
    return 'file' if media else 'text'


def prepare_phone(args):
    """The manifest's finite send variants, resolved through the same native contact authority."""
    reference = args.get('recipient', '')
    if reference.startswith(('wechat:', 'weixin:')):
        prepared = prepare_wechat(args)
        prepared['args']['task_type'] = args['task_type']
    else:
        from .effects import prepare_message
        pinned, _ = prepare_message({'target': reference, 'message': '', 'action': 'send'})
        prepared = {'args': {**args, 'recipient': pinned['target']}, 'consent': {'target': pinned['target']}}
    prepared['consent']['message_kind'] = 'file' if args['task_type'] == 'send_file' else 'text'
    return prepared
