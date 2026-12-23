import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync, mkdtempSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import Ajv2020Module from 'ajv/dist/2020.js';
import {TOOL_EXPOSURE} from '../src/capability/scope.ts';
import {admitReceipt} from '../src/capability/receipt.ts';
import {bundledPackagePolicies} from '../src/capability/packages.ts';
import {prepareWechatNameRecipient} from '../../../../../capability/contracts/send-recipient.ts';
import * as sdk from '../../../../../capability/sdk/ts/receipt.ts';
import {desktopReceipt} from '../../../../../capability/packages/desktop/server/receipt.ts';

const root = new URL('../../../../../', import.meta.url);
const contracts = new URL('capability/contracts/', root);
const read = (path: string) => JSON.parse(readFileSync(new URL(path, contracts), 'utf8'));
const ajv = new Ajv2020Module.default({strict: true});
ajv.addFormat('date-time', value => Number.isFinite(Date.parse(value)));
const validReceipt = ajv.compile(read('receipt.v1.schema.json'));
const validManifest = ajv.compile(read('manifest.v1.schema.json'));
const validPlugin = ajv.compile(read('upstream/plugin-1.0.0.schema.json'));
const receiptExample = (name: string): sdk.Receipt => read(`examples/receipts/${name}.json`);
const pluginExample = (name = 'mijia') => read(`examples/${name}/plugin.json`);
const extension = (plugin: ReturnType<typeof pluginExample>) => plugin.extensions['ai.yimi.capability'];

test('WeChat name consent preserves display spelling and uses the NFC name scope',()=>{
  for(const raw of ['李四',' wechat: 李四 ','WEIXIN: name:李四','name: 李四'])
    assert.deepEqual(prepareWechatNameRecipient(raw),{target:'wechat:name:李四',display_name:'李四'});
  assert.deepEqual(prepareWechatNameRecipient('e\u0301'),{target:'wechat:name:é',display_name:'e\u0301'});
  for(const raw of [null,'','  ','😀','搜索','id:wxid_1','wechat:id:wxid_1'])
    assert.throws(()=>prepareWechatNameRecipient(raw),/SEND_RECIPIENT_UNRESOLVED/);
});

test('native tool impact classes cover every scoped tool and use the fixed catalogue', () => {
  const policy = read('native-tool-scope.v1.json');
  const {bridge_tools, listing, scopes} = TOOL_EXPOSURE;
  assert.equal(listing, 'off');
  assert.deepEqual(bridge_tools, ['tool_search', 'tool_describe', 'tool_call']);
  assert.deepEqual(bridge_tools.map(name => policy.tool_effects[name]), ['observe', 'observe', 'workspace']);
  assert.deepEqual(Object.keys(scopes).sort(), ['build', 'care', 'guest', 'owner', 'owner_uncertain']);
  for (const [scope, exposure] of Object.entries(scopes)) {
    const allowed = scope === 'owner' ? policy.conversation_tools : policy.restricted_tools[scope];
    const layered = scope === 'owner' || scope === 'build';
    assert.equal(exposure.mode, layered ? 'two_layer' : 'direct');
    for (const name of bridge_tools) assert.equal(allowed.includes(name), layered);
    if (exposure.mode === 'two_layer') {
      assert.deepEqual(exposure.direct_core_tools, [...(scope === 'owner' ? ['delegate_task', 'clarify'] : []), 'skills_list', 'skill_view']);
      const all: string[] = [...exposure.direct_core_tools, ...bridge_tools, ...exposure.deferred_core_tools];
      assert.equal(new Set(all).size, all.length);
      for (const name of [...Object.values(policy.action_toolsets).flat(), 'execute_code', 'skill_manage'])
        assert.ok(exposure.deferred_core_tools.includes(String(name)));
    }
  }
  const names = new Set<string>([...policy.conversation_tools,
    ...Object.keys(policy.conversation_tool_actions ?? {}),
    ...Object.values(policy.restricted_tools).flat() as string[],
    ...Object.values(policy.action_toolsets).flat() as string[]]);
  const packageTools = new Set<string>([...bundledPackagePolicies].flatMap(([identity, tool]) => [
    identity, ...(tool.aliases ?? []).filter(alias => !alias.startsWith('mcp__')),
  ]));
  const classes = read('effect-classes.v1.json').classes;
  for (const name of names) assert.ok(Object.hasOwn(policy.tool_effects, name) || packageTools.has(name), name);
  for (const spec of Object.values(policy.tool_effects) as (string|{effect_by_arg:Record<string,Record<string,string>>})[]) {
    if (typeof spec === 'string') assert.ok(Object.hasOwn(classes, spec));
    else {
      assert.equal(Object.keys(spec.effect_by_arg).length, 1);
      for (const effect of Object.values(Object.values(spec.effect_by_arg)[0]!)) assert.ok(Object.hasOwn(classes, effect));
    }
  }
  assert.equal(policy.tool_effects.session_search, 'observe');
  assert.equal(policy.tool_effects.capability_find, 'observe');
  assert.equal(Object.hasOwn(policy.tool_effects, 'paios_model_settings_read'), false);
  assert.deepEqual(policy.conversation_tool_actions, {paios_capability_registry: ['find']});
});

for (const name of readdirSync(new URL('examples/receipts/', contracts))) {
  test(`receipt fixture ${name} validates and preserves its facts`, () => {
    const body = read(`examples/receipts/${name}`);
    assert.equal(validReceipt(body), true, ajv.errorsText(validReceipt.errors));
    assert.deepEqual(admitReceipt(body), body);
  });
}
for (const name of ['mijia', 'wechat-mac', 'pdf-batch']) {
  test(`manifest fixture ${name} validates in both contracts`, () => {
    const plugin = pluginExample(name);
    assert.equal(validPlugin(plugin), true, ajv.errorsText(validPlugin.errors));
    assert.equal(validManifest(extension(plugin)), true, ajv.errorsText(validManifest.errors));
  });
}

test('missing or empty units violate admission; unitless values explicitly use none', () => {
  const body = receiptExample('pdf-batch.partial');
  const first = body.values[0]!;
  for (const invalid of [undefined, '', ' ']) {
    const raw = {...body, values: [{...first, unit: invalid}]};
    assert.equal(validReceipt(raw), false);
    const admitted = admitReceipt(raw);
    assert.equal(admitted.status.state, 'unknown');
    assert.equal(admitted.status.reason_code, 'CAPABILITY_RECEIPT_INVALID');
    assert.equal(admitted.unknowns[0]!.about, 'contract_violation');
  }
  first.unit = 'none';
  assert.equal(validReceipt(body), true);
});

for (const verification of ['not_verified', 'unknown'] as const) {
  test(`success with only ${verification} effects becomes unknown`, () => {
    const raw = receiptExample('wechat-send.verified');
    raw.effects[0]!.verification = verification;
    const snapshot = structuredClone(raw);
    const admitted = admitReceipt(raw);
    assert.equal(admitted.status.state, 'unknown');
    assert.equal(admitted.unknowns.at(-1)!.about, 'contradiction');
    assert.deepEqual(raw, snapshot);
    assert.deepEqual(admitted.effects, raw.effects);
  });
}
test('mixed verification becomes partial; service_ack and read-only success are preserved', () => {
  const body = receiptExample('wechat-send.verified');
  body.effects.push({...body.effects[0]!, verification: 'not_verified'});
  assert.equal(admitReceipt(body).status.state, 'partial');
  assert.equal(admitReceipt(receiptExample('mijia.succeeded')).status.state, 'succeeded');
  assert.equal(admitReceipt(sdk.succeeded()).status.state, 'succeeded');
});

for (const code of ['TOOL_TIMEOUT', 'MIJIA_DISCONNECTED', 'TIMEOUT', 'TRANSPORT_DISCONNECTED_BEFORE_ACK']) {
  test(`${code} never proves failure or permits a blind retry`, () => {
    const body = sdk.failed({status: {reason_code: code}, next: {retry: 'allowed'}});
    const admitted = admitReceipt(body);
    assert.equal(admitted.status.state, 'unknown');
    assert.equal(admitted.status.reason_code, code);
    assert.equal(admitted.next.retry, 'after_check');
    assert.equal(body.status.state, 'failed');
  });
}
test('a package cannot author a gateway rejection', () => {
  const admitted = admitReceipt(sdk.rejected());
  assert.equal(admitted.status.state, 'unknown');
  assert.equal(admitted.status.reason_code, 'CAPABILITY_PACKAGE_REJECTED');
  assert.equal(admitted.next.retry, 'after_check');
});
for (const raw of [null, 'done', {success: true}, {isError: false}, {receipt: 2}, sdk.to_mcp_result(sdk.succeeded())]) {
  test(`non-receipt ${JSON.stringify(raw)} stays unknown`, () => {
    const admitted = admitReceipt(raw);
    assert.equal(admitted.status.state, 'unknown');
    assert.equal(admitted.status.reason_code, 'CAPABILITY_RECEIPT_INVALID');
    assert.deepEqual(admitted.effects, []);
  });
}
test('additive receipt fields survive; malformed job revisions fail without a second job store', () => {
  const raw = {...sdk.running(), future_optional_field: {count: 3}};
  assert.deepEqual(admitReceipt(raw), raw);
  assert.equal(validReceipt(sdk.running({job: {id: 'job', revision: -1}})), false);
  assert.equal(validReceipt(sdk.running({job: {id: 'job', revision: 1.5}})), false);
});

for (const effect of ['spend', 'self_change']) {
  for (const byArg of [false, true]) {
    test(`yimi cannot declare ${effect}, by_arg=${byArg}; lead can`, () => {
      const manifest = extension(pluginExample('pdf-batch'));
      manifest.tools = {tool: byArg ? {effect_by_arg: {'$.action': {read: 'observe', act: effect}}} : {effect}};
      assert.equal(validManifest(manifest), false);
      manifest.maintainer = 'lead';
      assert.equal(validManifest(manifest), true, ajv.errorsText(validManifest.errors));
    });
  }
}
test('each tool declares exactly one classification, including every argument branch', () => {
  const manifest = extension(pluginExample());
  for (const tool of [{}, {effect: 'observe', effect_by_arg: {'$.action': {read: 'observe'}}},
    {effect_by_arg: {'$.action': {read: 'not_a_class'}}}]) {
    manifest.tools = {tool};
    assert.equal(validManifest(manifest), false);
  }
});
test('secret descriptors accept names only; values cannot be hidden under other fields', () => {
  const manifest = extension(pluginExample());
  manifest.secrets = [{name: 'mijia-session'}];
  assert.equal(validManifest(manifest), true);
  for (const field of ['value', 'env', 'token', 'store']) {
    manifest.secrets = [{name: 'MIJIA_SESSION', [field]: 'fixture-not-a-secret'}];
    assert.equal(validManifest(manifest), false);
  }
});
test('manifest scopes match current Hermes scopes including the derived care scope', () => {
  const manifest = extension(pluginExample());
  manifest.scopes = ['owner', 'owner_uncertain', 'guest', 'build', 'care'];
  assert.equal(validManifest(manifest), true);
  manifest.scopes.push('admin');
  assert.equal(validManifest(manifest), false);
});

const api = read('gateway-api.v1.json');
const ids = {task_id: '', session_id: 'session', tool_call_id: 'call', turn_id: 'turn', api_request_id: ''};
const call = {tool_name: 'wechat_send', args: {contact_id: 'fixture', owner_requested: true}, ...ids};
const result = {...call, result: {success: true}, duration_ms: 2, status: 'ok', error_type: null, error_message: null};
const payloads = {
  decide: {schema: 'PreToolCall', body: {...call, middleware_trace: []}},
  receipt: {schema: 'TransformToolResult', body: result},
  observe: {schema: 'PostToolCall', body: {...result, middleware_trace: []}},
  lineage: {schema: 'SubagentStart', body: {parent_session_id: 'parent', parent_turn_id: 'turn', parent_subagent_id: null,
    child_session_id: 'child', child_subagent_id: 'child-id', child_role: 'worker', child_goal: 'fixture'}},
};
for (const [path, {schema, body}] of Object.entries(payloads)) {
  test(`gateway ${path} accepts the documented hook payload, including legacy telemetry`, () => {
    const validate = ajv.compile(api.components.schemas[schema]);
    assert.equal(validate(body), true, ajv.errorsText(validate.errors));
    assert.equal(validate({...body, telemetry_schema_version: 'hermes.observer.v1'}), true);
    assert.equal(validate({...body, invented_run_id: 'forbidden'}), false);
    assert.equal(api.paths[`/gateway/${path}`].post.requestBody.content['application/json'].schema.$ref,
      `#/components/schemas/${schema}`);
    const status = path === 'observe' || path === 'lineage' ? '204' : '200';
    assert.ok(api.paths[`/gateway/${path}`].post.responses[status]);
    if (status === '204') assert.equal(api.paths[`/gateway/${path}`].post.responses[status].content, undefined);
  });
}
test('gateway directives are unambiguous and receipt responses contain only model_view', () => {
  assert.equal(api.openapi, '3.1.0');
  assert.equal(api['x-yimi-gateway-api'], 1);
  const validate = ajv.compile(api.components.schemas.Decision);
  for (const body of [{action: 'allow'}, {action: 'modify', args: {principal_id: 'owner'}},
    {action: 'block', message: 'blocked'}, {action: 'approve', message: 'approve', rule_key: 'yimi:fixture'}]) {
    assert.equal(validate(body), true, ajv.errorsText(validate.errors));
  }
  for (const body of [{action: 'allow', args: {}}, {action: 'modify'}, {action: 'block', message: ''},
    {action: 'approve', message: 'missing rule'}, {allow: true, block: 'ambiguous'}]) assert.equal(validate(body), false);
  const view = ajv.compile(api.components.schemas.ReceiptView);
  assert.equal(view({model_view: 'unknown'}), true);
  assert.equal(view({model_view: null}), true);
  for (const model_view of ['', '  ', 0]) assert.equal(view({model_view}), false);
  assert.equal(view({model_view: 'unknown', receipt: 1}), false);
  const model = ajv.compile(api.components.schemas.ModelContext);
  assert.equal(model({tools: [], report: {}, append: null}), true);
  assert.equal(model({tools: [], report: {}, append: {field: 'input', message: {role: 'system', content: 'facts'}}}), true);
  assert.equal(model({tools: [], report: {}, append: {field: 'input', message: {role: 'system', content: ''}}}), false);
});

test('effect catalogue maps nine classes to actual gate definitions and the owner policy', () => {
  const catalogue = read('effect-classes.v1.json');
  assert.deepEqual(Object.keys(catalogue.classes), ['observe', 'workspace', 'owner_data', 'send', 'account', 'delete', 'physical', 'spend', 'self_change']);
  for (const entry of Object.values(catalogue.classes) as {gates: {function: string; file: string}[]}[]) {
    for (const gate of entry.gates) {
      const source = readFileSync(new URL(gate.file, root), 'utf8');
      assert.ok(new RegExp(`(?:def |function |async |\\s)${gate.function.split('.').at(-1)}\\(`, 'u').test(source), `${gate.function} in ${gate.file}`);
    }
  }
  assert.equal(catalogue.owner_requested.forwarded_to_tool, false);
  // 主人 11-03：只有付款和首次发送确认。
  assert.equal(catalogue.owner_requested.current_rule, 'Only sending requires ordinary effect confirmation; physical actions require a verified owner request.');
});
test('TS receipt SDK masks both declared known and unknown credential formats',t=>{
  const folder=mkdtempSync(join(tmpdir(),'sdk-secret-'));
  const canaries=['sk-'+'synthetic_canary_3141592653589793','synthetic_credential_2718281828459045'];
  const previous={API_SERVER_KEY:process.env.API_SERVER_KEY,PAIOS_AGENTBAY_KEY_FILE:process.env.PAIOS_AGENTBAY_KEY_FILE};
  writeFileSync(join(folder,'canary.key'),canaries[1]!);
  process.env.API_SERVER_KEY=canaries[0];
  process.env.PAIOS_AGENTBAY_KEY_FILE=join(folder,'canary.key');
  t.after(()=>{for(const [name,old] of Object.entries(previous)){
    if(old===undefined)delete process.env[name];else process.env[name]=old;
  }rmSync(folder,{recursive:true,force:true});});
  const body=sdk.succeeded({values:['public-observation',...canaries].map((text,index)=>sdk.value(
    `fixture-${index}`,text,'text','observed','fixture','2026-10-24T00:00:00Z'))});
  const result=sdk.to_mcp_result(body,canaries.join(' '));
  const wire=JSON.stringify(result);
  assert.match(wire,/public-observation/u);
  assert.deepEqual(canaries.map(secret=>wire.split(secret).length-1),[0,0]);
  assert.equal(body.values[2]?.value,canaries[1]);
});

test('Python and TS helpers produce identical schema-valid MCP receipts for every state', () => {
  const states = ['succeeded', 'partial', 'failed', 'unknown', 'running', 'accepted', 'waiting', 'cancelled', 'rejected'] as const;
  const time = '2026-10-24T13:03:12Z';
  const fields = {effects: [sdk.effect('workspace', 'workspace/output', 'write', 'verified', 'fixture readback')],
    values: [sdk.value('temperature', 26.25, '°C', 'observed', 'fixture', time)],
    unknowns: [sdk.unknown_fact('reader', 'no read receipt')]};
  const python = spawnSync('python3', ['-c',
    'import json,sys; from capability.sdk.python import yimi_receipt as s; states,fields=json.load(sys.stdin); print(json.dumps([s.to_mcp_result(getattr(s,state)(**fields)) for state in states]))'],
    {cwd: root, input: JSON.stringify([states, fields]), encoding: 'utf8', env: {...process.env, PYTHONDONTWRITEBYTECODE: '1'}});
  assert.equal(python.status, 0, python.stderr);
  const actual = states.map(state => sdk.to_mcp_result(sdk[state](fields)));
  assert.deepEqual(actual, JSON.parse(python.stdout));
  for (const result of actual) assert.equal(validReceipt(result.structuredContent), true, ajv.errorsText(validReceipt.errors));
  const body = sdk.partial({status: {progress: {done: 47, total: 50, unit: '份'}}});
  assert.equal(sdk.to_mcp_result(body).content[0]!.text, 'partial 47/50 份');
  assert.equal(sdk.to_mcp_result(body, 'partial\n47/50\t份').content[0]!.text, 'partial 47/50 份');
});

test('desktop and owner-mac truncated reads keep succeeded state and record the same truncated unknown', () => {
  const desktopCases = JSON.parse(readFileSync(new URL('capability/packages/desktop/tests/contract.yaml', root), 'utf8')).cases as any[];
  const desktopTruncated = desktopCases.filter(item => item.expect.unknowns?.includes('truncated'));
  assert.deepEqual(desktopTruncated.map(item => item.id), ['read-truncated', 'list_directory-truncated']);
  const tsUnknowns = desktopTruncated.map(item => {
    const body = desktopReceipt(item.tool, item.args, item.raw, '2026-10-24T00:00:00Z');
    assert.equal(validReceipt(body), true, ajv.errorsText(validReceipt.errors));
    assert.equal(body.status.state, 'succeeded');
    assert.equal(body.status.reason_code, undefined);
    assert.deepEqual(body.unknowns.map(u => u.about), item.expect.unknowns);
    return body.unknowns[0]!;
  });
  const desktopPlain = desktopReceipt('list_directory', {path: '/Granted'}, desktopCases[1].raw, '2026-10-24T00:00:00Z');
  assert.deepEqual(desktopPlain.unknowns, []);
  const py = spawnSync('python3', ['-c', [
    'import importlib.util, json, pathlib',
    'root = pathlib.Path.cwd()',
    'spec = importlib.util.spec_from_file_location("om_receipts", root / "capability/packages/owner-mac/server/receipts.py")',
    'mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)',
    'cases = json.loads((root / "capability/packages/owner-mac/tests/contract.yaml").read_text())["cases"]',
    'out = {c["id"]: mod.convert(c["tool"], c["args"], c["raw"], at="2026-10-24T00:00:00Z") for c in cases if c["id"] in ("read-truncated", "read-success")}',
    'print(json.dumps(out, ensure_ascii=False))',
  ].join('\n')], {cwd: root, encoding: 'utf8', env: {...process.env, PYTHONDONTWRITEBYTECODE: '1'}});
  assert.equal(py.status, 0, py.stderr);
  const pyOut = JSON.parse(py.stdout);
  assert.equal(validReceipt(pyOut['read-truncated']), true, ajv.errorsText(validReceipt.errors));
  assert.equal(pyOut['read-truncated'].status.state, 'succeeded');
  assert.equal(pyOut['read-truncated'].status.reason_code, undefined);
  assert.deepEqual(pyOut['read-truncated'].unknowns, [tsUnknowns[0]]);
  assert.deepEqual(pyOut['read-success'].unknowns, []);
});

test('owner-mac receipts strip internal fields, default unitless to none, handle hermes_timed_out and classify all three errors', () => {
  const py = spawnSync('python3', ['-c', [
    'import importlib.util, json, pathlib',
    'root = pathlib.Path.cwd()',
    'spec = importlib.util.spec_from_file_location("om_receipts", root / "capability/packages/owner-mac/server/receipts.py")',
    'mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)',
    'om_spec = importlib.util.spec_from_file_location("om_conn", root / "integrations/hermes/personal_aios/owner_mac.py")',
    'om_conn = importlib.util.module_from_spec(om_spec); om_spec.loader.exec_module(om_conn)',
    'timed = mod.convert("exec", {"command": "sleep 99"}, {"returncode": 0, "output": "partial", "hermes_timed_out": True, "cwd": "/Granted", "cwd_observed": True, "environment_recreated": True}, at="2026-10-24T00:00:00Z")',
    'read = mod.convert("read", {"path": "/Granted/a.txt"}, {"content": "hi", "is_binary": False, "not_found": False, "truncated": False}, at="2026-10-24T00:00:00Z")',
    'errors = {k: mod.exception_result("exec", e)["structuredContent"] for k, e in [("invalid", ValueError("secret")), ("unbound", om_conn.OwnerMacUnbound("OWNER_MAC_PAUSED")), ("transport", ConnectionError("secret"))]}',
    'print(json.dumps({"timed": timed, "read": read, "errors": errors}, ensure_ascii=False))',
  ].join('\n')], {cwd: root, encoding: 'utf8', env: {...process.env, PYTHONDONTWRITEBYTECODE: '1'}});
  assert.equal(py.status, 0, py.stderr);
  const out = JSON.parse(py.stdout);
  const forbidden = new Set(['cwd', 'cwd_observed', 'hermes_timed_out', 'environment_recreated', 'is_binary', 'not_found']);
  for (const body of [out.timed, out.read, ...Object.values(out.errors) as any[]]) {
    assert.equal(validReceipt(body), true, ajv.errorsText(validReceipt.errors));
    assert.deepEqual(admitReceipt(body), body);
    for (const v of body.values) {
      assert.equal(forbidden.has(v.key), false, v.key);
      assert.notEqual(v.unit, '1', v.key);
    }
  }
  assert.equal(out.timed.status.state, 'unknown');
  assert.equal(out.timed.status.reason_code, 'MAC_TRANSPORT_UNKNOWN');
  assert.equal(out.timed.next.retry, 'after_check');
  assert.equal(out.timed.effects[0].verification, 'not_verified');
  assert.equal(out.read.values.find((v: any) => v.key === 'truncated')?.unit, 'none');
  assert.deepEqual(out.errors.invalid.status, {state: 'failed', reason_code: 'MAC_ARGUMENT_INVALID'});
  assert.equal(out.errors.invalid.next.retry, 'forbidden');
  assert.deepEqual(out.errors.unbound.status, {state: 'failed', reason_code: 'OWNER_MAC_PAUSED'});
  assert.equal(out.errors.unbound.next.retry, 'forbidden');
  assert.deepEqual(out.errors.transport.status, {state: 'unknown', reason_code: 'MAC_TRANSPORT_UNKNOWN'});
  assert.equal(out.errors.transport.next.retry, 'after_check');
});
