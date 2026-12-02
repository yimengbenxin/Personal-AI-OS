"""An injected neutral entry preserves existing identity and receipt authorities."""
from types import SimpleNamespace

import importlib.util
from pathlib import Path
import unittest

from capability.sdk.python.entry import CapabilityEntry
from integrations.hermes.capability_entry import HermesCapabilityEntry
from integrations.hermes import yimi_call_context


def load(name):
    source = Path(__file__).parents[2] / 'integrations/hermes/personal_aios' / (name + '.py')
    spec = importlib.util.spec_from_file_location(name, source)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


tool_context = load('call_context').tool_context
publish_receipt = load('receipt_source').publish_receipt


CALL = dict(task_id='task', session_id='session', tool_call_id='tool', turn_id='turn', api_request_id='request')
IDENTITY = dict(principal_id='owner', profile='default', run_id='admitted', child_id='child:1',
                task_id='task', tool_call_id='tool', tool_name=None,
                lineage=['child:parent', 'child:1'], session_id='conversation')


class CapabilityEntryContract(unittest.TestCase):
    def test_package_uses_injected_entry_and_existing_authority_responses(self):
        calls = []

        def request(operation, body):
            calls.append((operation, body))
            return {'context': IDENTITY} if operation == 'tool-context' else {'receipt_ref': 'receipt:1'}

        entry: CapabilityEntry = HermesCapabilityEntry(SimpleNamespace(_gateway_request=request))
        token = yimi_call_context._call.set(CALL)
        receipt = {'receipt': 1, 'status': {'state': 'succeeded'}, 'effects': [], 'values': [],
                   'content': [], 'unknowns': [], 'next': {'retry': 'forbidden', 'waiting_on': 'none'}}
        try:
            identity = entry.identity()
            assert identity == IDENTITY
            assert identity != CALL
            assert identity['tool_name'] is None
            assert entry.context() == {'context': IDENTITY}
            assert entry.report('package:fixture', receipt) == {'receipt_ref': 'receipt:1'}
        finally:
            yimi_call_context._call.reset(token)
        assert calls == [('tool-context', CALL)] * 2 + [('source-receipt', {**CALL, 'source': 'package:fixture', 'receipt': receipt})]


    def test_compatibility_wrappers_preserve_public_call_and_ack(self):
        calls = []
        provider = SimpleNamespace(_gateway_request=lambda operation, body: calls.append((operation, body)) or {'ack': True})
        assert tool_context(provider, CALL) == {'ack': True}
        assert publish_receipt(provider, 'fixture', {'receipt': 1}, CALL) == {'ack': True}
        assert calls[0] == ('tool-context', CALL)
        assert calls[1] == ('source-receipt', {**CALL, 'source': 'fixture', 'receipt': {'receipt': 1}})


    def test_unbound_identity_and_authority_errors_surface_without_reporting(self):
        calls = []
        entry = HermesCapabilityEntry(SimpleNamespace(_gateway_request=lambda *args: calls.append(args)))
        token = yimi_call_context._call.set(None)
        try:
            with self.assertRaisesRegex(RuntimeError, 'native_tool_context_required'):
                entry.identity()
            with self.assertRaisesRegex(RuntimeError, 'native_tool_context_required'):
                entry.context()
            with self.assertRaisesRegex(RuntimeError, 'native_tool_context_required'):
                entry.report('fixture', {'receipt': 1})
        finally:
            yimi_call_context._call.reset(token)
        assert calls == []

        def unavailable(*args):
            raise ConnectionError('fixture platform unavailable')

        entry = HermesCapabilityEntry(SimpleNamespace(_gateway_request=unavailable))
        with self.assertRaisesRegex(ConnectionError, 'fixture platform unavailable'):
            entry.context(CALL)
        with self.assertRaisesRegex(ConnectionError, 'fixture platform unavailable'):
            entry.report('fixture', {'receipt': 1}, CALL)


if __name__ == "__main__":
    unittest.main()
