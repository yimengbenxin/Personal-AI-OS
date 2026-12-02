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
            result = send_recipients.prepare_wechat_send(args)
        return result

    def test_known_and_new_recipients_use_their_display_name_without_a_mac_preread(self):
        directory = {'platforms': {'wechat': [{'id': 'wxid_one', 'name': '测试联系人'}]}}
        observed = Mock(side_effect=AssertionError('preparation must not read the Mac'))
        known = self.prepare(directory, {'recipient': 'wechat:id:wxid_one', 'text': '原文'}, observed)
        self.assertEqual(known['args']['recipient'], '测试联系人')
        self.assertEqual(known['consent']['target'], 'wechat:name:测试联系人')
        self.assertNotIn('force_once', known['consent'])
        self.assertNotIn('chat_identity', known['args'])
        fresh = self.prepare(directory, {'recipient': '新联系人', 'text': '原文'}, observed)
        self.assertEqual(fresh['args']['recipient'], '新联系人')
        observed.assert_not_called()

    def test_cached_duplicate_names_are_left_to_the_visible_search(self):
        directory = {'platforms': {'wechat': [
            {'id': 'one', 'name': '同名'}, {'id': 'two', 'name': '同名'}]}}
        self.assertEqual(self.prepare(directory, {'recipient': '同名', 'text': '原文'})['args']['recipient'], '同名')

    def test_existing_recipient_consent_does_not_cover_another_recipient(self):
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
  processing:{{path_id:'text'}},source:{{channel:'chat'}},speakers:[]}},record:{{...context,state:'running'}}}};
const ports={{storage,admission:{{find:()=>entry}},ownerOrigin:async()=>undefined,paymentSource:()=>({{ride_allowed:false}})}};
const effect={{kind:'send',recipient:prepared.target,task_type:'message.text',requested:true}};
const confirmation=id=>({{request_id:id,confirmation:{{confirmed_by:'owner',
  confirmation_id:nativeApprovalId('owner','run',id),surface:{{device_id:'phone',device_type:'phone'}},
  confirmed_at:'2026-10-29T12:00:00.000Z'}}}});
await effectConsent(ports,context,effect,true,false,'old',confirmation('old').confirmation);
const gates={{effectConsent:(...args)=>effectConsent(ports,...args)}};
const call={{...prepared,context,effect:'send',task_type:'message.text',owner_requested:true,
  scope_allowed:true,consent_required:true}};
const repeat=await decideConsent(gates,call,undefined,'repeat');
const other=await decideConsent(gates,{{...call,target:'wechat:id:wxid_other'}},undefined,'other');
console.log(JSON.stringify({{repeat,other}}));
'''
        completed = subprocess.run(['node', '--input-type=module', '-e', script],
                                   input=json.dumps(prepared['consent']), capture_output=True, text=True)
        self.assertEqual(completed.returncode, 0, completed.stderr)
        decisions = json.loads(completed.stdout)
        self.assertEqual(decisions['repeat']['action'], 'allow')
        self.assertEqual(decisions['other']['action'], 'approve')



if __name__ == "__main__":
    unittest.main()
