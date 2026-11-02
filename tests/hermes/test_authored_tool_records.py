"""A Kanban source receipt proves a persisted record, not the caller's diagnosis."""
import json

from test_native_kanban_receipts import kanban_producer
from test_provider_context import native_runtime


def test_kanban_receipt_does_not_claim_authored_content_was_verified(kanban_producer):
    create, publications, kb, kbc = kanban_producer
    authored = {'title': 'Caller claims the delivery completed',
                'body': 'Caller claims the recipient acknowledged the attachment'}
    result = create({**authored, 'assignee': 'default', 'initial_status': 'blocked'})
    assert result['ok'] is True
    with kbc.connect_closing() as connection:
        task = kb.get_task(connection, result['task_id'])
        assert task.id == result['task_id'] and task.status == 'blocked'
        assert task.title == authored['title'] and task.body == authored['body']
    assert result['content_provenance'] == {
        'input_source': 'caller', 'fields': ['title', 'body'], 'verification': 'not_performed'}
    assert len(publications) == 1
    publication = publications[0]
    assert publication['source'] == 'native-kanban-create'
    assert publication['tool_call_id'] == 'create-call'
    receipt = publication['receipt']
    assert receipt['status']['state'] == 'succeeded'
    assert receipt['effects'][0]['ref'] == task.id
    assert receipt['effects'][0]['verification'] == 'service_ack'
    assert {item['value'] for item in receipt['values']} == {task.id, task.status}
    assert receipt['content'] == []
    assert receipt['unknowns'] == [{'about': 'Caller task content',
        'why': 'Task storage does not verify the assertions in the caller title or body.'}]
    assert all(text not in json.dumps(receipt) for text in authored.values())
