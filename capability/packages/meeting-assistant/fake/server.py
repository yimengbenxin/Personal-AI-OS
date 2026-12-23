"""Offline demo only. No socket, credentials, Apple Events, owner files or media."""
import hashlib
import json
from copy import deepcopy
from pathlib import Path

from capability.sdk.python.yimi_receipt import effect, receipt, unknown_fact, value

from ..server.contract import validate_plan
from ..server.server import register as real_register

SNAPSHOT = 'snapshot:demo'
UTTERANCE = 'utterance:demo'
FRAME = 'frame:demo'
SUGGESTION = 'suggestion:demo'


def content(key, payload, provenance):
    text = json.dumps(payload, ensure_ascii=False)
    return {'key': key, 'text': text, 'provenance': provenance}


class FakePlatform:
    def __init__(self):
        self.demo = json.loads((Path(__file__).parents[1] / 'tests/demo.json').read_text())
        self.approved = False
        self.writes = 0
        self.calls = {}

    def confirm(self):
        """Test harness simulates platform consent; never registered as an MCP tool."""
        self.approved = True

    def invoke(self, tool, arguments):
        snapshot, plan = self.demo['snapshot'], self.demo['plan']
        target = snapshot['target']['target_id']
        if arguments.get('target_id', target if tool == 'read_deck' else None) != target:
            return receipt('failed', status={'reason_code': 'PRESENTATION_TARGET_MISMATCH'})
        at, edit = snapshot['observed_at'], plan['edits'][0]
        if tool == 'read_deck':
            words = [{'utterance_id': UTTERANCE, 'text': edit['after_text']}]
            return receipt(
                'succeeded',
                values=[value('slide_number', snapshot['slide_number'], '页', 'observed', 'fixture:Keynote', at)],
                content=[
                    content('slide_snapshot', snapshot, 'observed'),
                    {'key': 'snapshot_ref', 'text': SNAPSHOT, 'provenance': 'observed'},
                    content('meeting_words', words, 'observed'),
                    content('meeting_frames', [{'frame_ref': FRAME}], 'observed'),
                ],
            )
        if tool == 'locate_region':
            if arguments.get('utterance_id') != UTTERANCE:
                return receipt('failed', status={'reason_code': 'MEETING_UTTERANCE_NOT_FOUND'})
            if arguments.get('snapshot_ref') != SNAPSHOT or arguments.get('frame_refs') != [FRAME]:
                return receipt('failed', status={'reason_code': 'MEETING_REFERENCE_NOT_FOUND'})
            region = {
                'utterance_id': UTTERANCE, 'snapshot_ref': SNAPSHOT,
                'slide_id': edit['slide_id'], 'element_id': edit['element_id'],
            }
            pointing = {
                **region, 'frame_refs': [FRAME], 'evidence_kind': 'projected_pointing',
                'slide_bbox': snapshot['elements'][0]['bbox'], 'state': 'matched',
            }
            suggestion = {
                **region, 'id': SUGGESTION, 'scope_session_id': plan['scope_session_id'],
                'agreement': 'agreed', 'op': edit['op'], 'after_text': edit['after_text'],
                'basis_refs': [UTTERANCE, SNAPSHOT, FRAME],
            }
            return receipt('succeeded', content=[
                content('pointing', pointing, 'inferred'),
                content('suggestion', suggestion, 'inferred'),
            ])
        if tool == 'plan_text':
            if arguments.get('base_snapshot_ref') != SNAPSHOT or arguments.get('suggestion_ids') != [SUGGESTION]:
                return receipt('failed', status={'reason_code': 'MEETING_REFERENCE_NOT_FOUND'})
            validate_plan(plan)
            return receipt('succeeded', content=[content('text_plan', plan, 'inferred')])
        if tool == 'edit_status':
            key = arguments.get('idempotency_key') or arguments['operation_id'].removeprefix('op:')
            if prior := self.calls.get(key):
                return deepcopy(prior['receipt'])
            return receipt(
                'unknown', status={'reason_code': 'PRESENTATION_OPERATION_UNKNOWN'},
                unknowns=[unknown_fact('operation', 'No fixture audit for this operation.')],
                next={'retry': 'after_check', 'check_with': 'edit_status'},
            )
        validate_plan(plan)
        if arguments['plan_id'] != plan['plan_id'] or arguments['plan_sha256'] != plan['plan_sha256']:
            return receipt('failed', status={'reason_code': 'PRESENTATION_PLAN_HASH_MISMATCH'})
        key = arguments['idempotency_key']
        identity = (target, arguments['plan_id'], arguments['plan_sha256'])
        if prior := self.calls.get(key):
            if prior['identity'] != identity:
                return receipt('failed', status={'reason_code': 'IDEMPOTENCY_CONFLICT'})
            return deepcopy(prior['receipt'])
        if not self.approved:
            return receipt('waiting', status={'reason_code': 'needs_confirmation'},
                           next={'waiting_on': 'owner', 'needs_confirmation': 'fixture:confirmation'})
        # This changes only an in-memory demo string, after explicit test-harness confirmation.
        self.writes += 1
        after = hashlib.sha256(edit['after_text'].encode()).hexdigest()
        snapshot['elements'][0].update(text=edit['after_text'], text_sha256=after)
        ref = 'fixture:read-back:demo'
        item = {
            'id': edit['work_item_id'], 'label': plan['preview_items'][0], 'state': 'succeeded',
            'effect_refs': [ref], 'slide_id': edit['slide_id'], 'slide_number': edit['slide_number'],
        }
        check = {
            'work_item_id': edit['work_item_id'], 'before_text_sha256': edit['before_text_sha256'],
            'after_text_sha256': after, 'saved_at': at, 'read_back_at': at, 'evidence_ref': ref,
        }
        result = {
            'version': 1, 'operation_id': 'op:' + key, 'target': plan['target'],
            'plan_sha256': plan['plan_sha256'], 'revision': 1, 'items': [item], 'checks': [check],
            'file_sha256': hashlib.sha256(b'fixture-memory-only').hexdigest(),
            'saved_at': at, 'review_status': 'awaiting_owner',
        }
        body = receipt(
            'succeeded', effects=[effect('owner_data', target, 'document.text.update', 'verified', ref, ref)],
            values=[value('completed', 1, '处', 'observed', ref, at)],
            content=[content('edit_result', result, 'observed')],
        )
        body['work_items'] = [item]
        self.calls[key] = {'identity': identity, 'receipt': deepcopy(body)}
        return body


def register(host):
    real_register(host, FakePlatform())
