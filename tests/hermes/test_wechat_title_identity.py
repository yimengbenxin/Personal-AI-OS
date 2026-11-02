"""A cached directory or visible AX search cannot prove the contact list is complete."""
import importlib
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import types
import unittest
from unittest.mock import Mock, patch


MODULE_PATH = Path(__file__).resolve().parents[2] / 'integrations/hermes/personal_aios/send_recipients.py'
spec = importlib.util.spec_from_file_location('_send_recipients_under_test', MODULE_PATH)
send_recipients = importlib.util.module_from_spec(spec)
spec.loader.exec_module(send_recipients)


def ambiguity_notice(value):
    return any(word in value.lower() for word in ('同名', '重名', '不唯一', '多个联系人', 'ambigu'))


class WeChatTitleIdentity(unittest.TestCase):
    def prepare(self, directory, args, observation=None):
        gateway = types.ModuleType('gateway')
        gateway.__path__ = []
        channel_directory = types.ModuleType('gateway.channel_directory')
        channel_directory.load_directory = Mock(return_value=directory)
        gateway.channel_directory = channel_directory
        with patch.dict(sys.modules, {
            'gateway': gateway,
            'gateway.channel_directory': channel_directory,
        }):
            result = send_recipients.prepare_wechat_send(args, observation=observation)
        return result

    def test_single_cached_row_observes_mac_and_requires_per_send_confirmation(self):
        observation = Mock(return_value={'returncode': 0, 'output': '{}'})
        result = self.prepare(
            {'platforms': {'wechat': [
                {'id': 'wxid_one', 'name': '测试·联系人'},
            ]}},
            {'recipient': 'wechat:测试联系人', 'text': '原文'},
            observation,
        )

        self.assertEqual(result['args']['recipient'], 'wechat:id:wxid_one')
        self.assertEqual(result['args']['chat_identity'], {
            'display_name': '测试·联系人', 'unique': False, 'source': 'directory',
        })
        self.assertEqual(result['consent']['target'], 'wechat:id:wxid_one')
        self.assertTrue(result['consent']['force_once'])
        self.assertTrue(ambiguity_notice(result['consent']['confirmation_reason']))
        self.assertEqual(result['consent']['legacy_recipients'], [])
        observation.assert_called_once_with()

    def test_duplicate_directory_names_keep_explicit_ids_but_require_fresh_confirmation(self):
        directory = {'platforms': {'wechat': [
            {'id': 'wxid_one', 'name': '测试联系人'},
            {'id': 'wxid_two', 'name': '测试·联系人'},
        ]}}

        first_observation, second_observation = Mock(return_value=None), Mock(return_value=None)
        first = self.prepare(
            directory, {'recipient': 'wechat:id:wxid_one', 'text': '给第一人'}, first_observation)
        second = self.prepare(
            directory, {'recipient': 'wechat:id:wxid_two', 'text': '给第二人'}, second_observation)

        self.assertEqual(first['consent']['target'], 'wechat:id:wxid_one')
        self.assertEqual(second['consent']['target'], 'wechat:id:wxid_two')
        self.assertEqual(first['args']['chat_identity'], {
            'display_name': '测试联系人', 'unique': False, 'source': 'directory',
        })
        self.assertEqual(second['args']['chat_identity'], {
            'display_name': '测试·联系人', 'unique': False, 'source': 'directory',
        })
        self.assertTrue(first['consent']['force_once'])
        self.assertTrue(second['consent']['force_once'])
        self.assertTrue(ambiguity_notice(first['consent']['confirmation_reason']))
        self.assertTrue(ambiguity_notice(second['consent']['confirmation_reason']))
        first_observation.assert_called_once_with()
        second_observation.assert_called_once_with()

    def test_ambiguous_display_name_pins_the_requested_name_and_requires_a_card(self):
        observation = Mock(return_value=None)
        result = self.prepare(
            {'platforms': {'wechat': [
                {'id': 'wxid_one', 'name': '测试联系人'},
                {'id': 'wxid_two', 'name': '测试·联系人'},
            ]}},
            {'recipient': 'wechat:测试联系人', 'text': '原文'},
            observation,
        )

        self.assertEqual(result['args']['recipient'], 'wechat:name:测试联系人')
        self.assertEqual(result['args']['chat_identity'], {
            'display_name': '测试联系人', 'unique': False, 'source': 'directory',
        })
        self.assertEqual(result['consent']['target'], 'wechat:name:测试联系人')
        self.assertTrue(result['consent']['force_once'])
        self.assertTrue(ambiguity_notice(result['consent']['confirmation_reason']))
        observation.assert_called_once_with()

    def test_recent_or_stale_alias_directory_and_one_visible_contact_never_prove_completeness(self):
        for updated in ('2000-01-01T00:00:00Z', '2026-10-29T20:00:00Z'):
            with self.subTest(updated=updated):
                observation = Mock(return_value={'returncode': 0, 'output': json.dumps({
                    'ok': True, 'windows': [{'chat_titles': ['测试联系人'], 'nodes_truncated': False}],
                })})
                result = self.prepare({'updated_at': updated, 'platforms': {'wechat': [
                    {'id': 'wxid_alias', 'name': '测试联系人'},
                ]}}, {'recipient': 'wechat:id:wxid_alias', 'text': '原文'}, observation)
                self.assertFalse(result['args']['chat_identity']['unique'])
                self.assertTrue(result['consent']['force_once'])
                self.assertEqual(result['consent']['legacy_recipients'], [])
                observation.assert_called_once_with()

    def test_cached_title_cannot_reuse_existing_grant_in_the_real_consent_authority(self):
        prepared = self.prepare({'platforms': {'wechat': [
            {'id': 'wxid_one', 'name': '测试联系人'},
        ]}}, {'recipient': 'wechat:id:wxid_one', 'text': '原文'}, Mock(return_value=None))
        source = MODULE_PATH.parents[3] / '01-product-half-finished/backend/services/personal-aios-integration/src'
        script = f'''
import {{effectConsent}} from {json.dumps((source / 'effect-consent.ts').as_uri())};
import {{decideConsent}} from {json.dumps((source / 'capability/consent/decision.ts').as_uri())};
import {{nativeApprovalId}} from {json.dumps((source / 'voiceprint/confirmation.ts').as_uri())};
import {{readFileSync}} from 'node:fs';
const prepared=JSON.parse(readFileSync(0,'utf8')),saved=new Map();
const storage={{
  read:async(ns,key)=>{{if(!saved.has(ns+key))throw Object.assign(Error(),{{code:'ENOENT'}});return saved.get(ns+key);}},
  publish:async(ns,key,bytes)=>{{saved.set(ns+key,bytes);return bytes;}}
}};
const context={{run_id:'run',session_id:'session',tool_call_id:'call'}};
const entry={{d:{{principal_id:'owner',user_identity:'owner',origin:'explicit_user_prompt',
  device_type:'phone',device_id:'phone',media_type:'text',content:{{text:'发送'}},
  processing:{{path_id:'text'}},source:{{channel:'chat'}},speakers:[]}},record:{{state:'running'}}}};
const ports={{storage,admission:{{find:()=>entry}},ownerOrigin:async()=>undefined,paymentSource:()=>({{ride_allowed:false}})}};
const effect={{kind:'send',recipient:prepared.target,task_type:'message.text',requested:true}};
const confirmation=id=>({{request_id:id,confirmation:{{confirmed_by:'owner',
  confirmation_id:nativeApprovalId('owner','run',id),surface:{{device_id:'phone',device_type:'phone'}},
  confirmed_at:'2026-10-29T12:00:00.000Z'}}}});
await effectConsent(ports,context,effect,true,false,'old',confirmation('old').confirmation);
const gates={{effectConsent:(...args)=>effectConsent(ports,...args)}};
const call={{...prepared,context,effect:'send',task_type:'message.text',owner_requested:true,
  scope_allowed:true,consent_required:true}};
const control=await decideConsent(gates,{{...call,force_once:false}},undefined,'control');
const first=await decideConsent(gates,call,undefined,'new');
const approved=await decideConsent(gates,call,confirmation('new'));
const next=await decideConsent(gates,call,undefined,'next');
console.log(JSON.stringify({{control,first,approved,next,saved:saved.size}}));
'''
        completed = subprocess.run(['node', '--input-type=module', '-e', script],
                                   input=json.dumps(prepared['consent']), capture_output=True, text=True)
        self.assertEqual(completed.returncode, 0, completed.stderr)
        decisions = json.loads(completed.stdout)
        self.assertEqual(decisions['control']['action'], 'allow')
        self.assertEqual(decisions['first']['action'], 'approve')
        self.assertEqual(decisions['approved']['action'], 'allow')
        self.assertEqual(decisions['next']['action'], 'approve')
        self.assertEqual(decisions['saved'], 2)

    def test_missing_directory_row_uses_unverified_search_title_and_never_claims_uniqueness(self):
        ax_read = {
            'ok': True,
            'content_exposed': True,
            'windows': [{
                'title': 'WeChat 搜索',
                'nodes': [
                    {'role': 'AXTextField', 'title': '搜索', 'value': '新联系人'},
                    {'role': 'AXCell', 'title': '新联系人', 'description': '联系人'},
                ],
                'inputs': [{'title': '搜索', 'value': '新联系人'}],
                'chat_titles': ['新联系人'],
                'truncated': True,
            }],
        }
        observation = Mock(return_value={
            'returncode': 0, 'output': json.dumps(ax_read, ensure_ascii=False),
        })
        result = self.prepare(
            {'platforms': {'wechat': [{'id': 'wxid_other', 'name': '另一个人'}]}},
            {'recipient': 'wechat:新联系人', 'text': '原文'},
            observation,
        )

        observation.assert_called_once_with()
        self.assertEqual(result['args']['recipient'], 'wechat:name:新联系人')
        self.assertEqual(result['args']['chat_identity'], {
            'display_name': '新联系人', 'unique': False,
            'source': 'mac-contact-search-unverified',
        })
        self.assertEqual(result['consent']['target'], 'wechat:name:新联系人')
        self.assertTrue(result['consent']['force_once'])
        self.assertTrue(result['consent']['confirmation_reason'])


if __name__ == '__main__':
    unittest.main(verbosity=2)
