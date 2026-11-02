"""Publish the native task store's acknowledgement at the producer boundary."""
import json
from datetime import datetime, timezone

from .receipt_source import publish_receipt


def register(ctx, provider):
    from tools import kanban_tools
    from tools.registry import registry
    from hermes_cli import kanban_db as kb, kanban_db_connect as kbc

    native = registry.get_entry('kanban_create')

    def create(args, **kwargs):
        from capability.sdk.python.yimi_receipt import effect, succeeded, value
        result = json.loads(native.handler(args, **kwargs))
        if result.get('ok') is not True:
            return json.dumps(result, ensure_ascii=False)
        with kbc.connect_closing(board=args.get('board')) as connection:
            task = kb.get_task(connection, result['task_id'])
        stamp = datetime.fromtimestamp(task.created_at, timezone.utc).isoformat() if task.created_at is not None else None
        facts = succeeded(effects=[effect('workspace', 'kanban:' + task.id, 'record_created_or_reused',
            'service_ack', 'Persisted native task record; caller content is not verified.', task.id)],
            values=[value('Task record', task.id, 'none', 'observed', 'kanban:' + task.id, stamp),
                    value('Stored task status', task.status, 'none', 'observed', 'kanban:' + task.id, stamp)] if stamp else [],
            unknowns=[{'about': 'Caller task content',
                'why': 'Task storage does not verify the assertions in the caller title or body.'}] +
                ([] if stamp else [{'about': 'Task creation time', 'why': 'The stored timestamp is unparseable.'}]))
        publish_receipt(provider, 'native-kanban-create', facts)
        return json.dumps({**result, 'receipt_scope': 'task_record_created_or_reused',
            'content_provenance': {'input_source': 'caller', 'fields': ['title', 'body'],
                                   'verification': 'not_performed'}}, ensure_ascii=False)

    if ctx.register_tool(native.name, native.toolset, native.schema, create,
            check_fn=native.check_fn, override=True) is None:
        raise RuntimeError('Native task receipt producer was not registered')
