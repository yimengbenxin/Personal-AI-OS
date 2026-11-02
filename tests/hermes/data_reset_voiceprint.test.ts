import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp, mkdir, readFile, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {loadRegistryCipher} from '../../01-product-half-finished/backend/services/personal-aios-integration/src/voiceprint/cipher.ts';

const repo = fileURLToPath(new URL('../..', import.meta.url));
const worker = join(repo, '01-product-half-finished/backend/services/personal-aios-integration/tools/data-reset-voiceprint.ts');
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const python = `
import json,sys
sys.path.insert(0,sys.argv[1])
import data_reset
import data_reset_keep
from data_reset_cold import Cold
settings=json.loads(sys.stdin.read())
drive=settings.pop('drive')
plan=data_reset.plan(settings,cold=Cold({'directory':drive}))
saved={}
take=data_reset_keep.take
def capture(settings,value,postgres):
  receipt=take(settings,value,postgres)
  for root,relative,_,mixed,_ in data_reset_keep.items(value['plan']):
    if mixed and 'voiceprints' in relative:
      saved[relative]=(data_reset_keep.Path(receipt['path'])/root/relative).is_file()
  return receipt
data_reset_keep.take=capture
result=data_reset.delete(settings,cold=Cold({'directory':drive}),cold_mode='delete')
print(json.dumps({'voiceprint':next(r['voiceprint_counts'] for r in plan['files'] if r['action']=='voiceprint'),
                  'voices':{r['path']:r['voiceprint_counts'] for r in plan['files'] if r['action']=='voiceprint'},
                  'snapshot':saved,'state':result['state'],'verification':result['verification']}))
`;

async function fixture(t: any) {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'rq102-voiceprint-')));
  t.after(() => rm(temp, {recursive: true, force: true}));
  const roots = Object.fromEntries(['owner','hermes','errands','secrets'].map(k => [k, join(temp, k)]));
  for (const path of [...Object.values(roots), join(temp, 'state'), join(temp, 'drive')]) await mkdir(path as string);
  const key = join(roots.secrets, 'voiceprint.key');
  await writeFile(key, Buffer.alloc(32, 13).toString('base64'));
  const cipher = await loadRegistryCipher(key);
  const model = {id:'synthetic', sha256:'a'.repeat(64), dim:2};
  const vector = Buffer.from(new Float32Array([1,0]).buffer).toString('base64');
  const set = (channel: string) => ({channel, model, samples:[{embedding:vector, speech_ms:2000, added_at:'2026-10-25T00:00:00Z'}],
    centroid:vector, enrolled_at:'2026-10-25T00:00:00Z', updated_at:'2026-10-25T00:00:00Z', consistency:{min:1,mean:1}});
  const clusters = Array.from({length:124}, (_, n) => ({cluster_id:String(n+1),model_sha256:model.sha256,centroid:vector,
    count:1,speech_ms:2000,created_at:'2026-10-25T00:00:00Z',last_seen:'2026-10-25T00:00:00Z'}));
  const assistant = ['system_tts','other_tts'].map(voice => ({voice,model_sha256:model.sha256,centroid:vector,count:1,
    speech_ms:2000,created_at:'2026-10-25T00:00:00Z',last_seen:'2026-10-25T00:00:00Z'}));
  const document = {schema:'paios.voiceprint.registry.v2',revision:9,next_number:125,owner_sets:[set('phone_app'),set('glasses')],
    call_owner:{...set('call'),source_sets:'synthetic'}, learned_owner:{ambient:{...set('ambient'),source_sets:'synthetic'}},
    conversation_owner:[set('mac')], assistant, clusters, face_recognition:true, recognition_hints:false,
    face_model_space:model.sha256, face_baseline_space:'b'.repeat(64),
    face_people:[{cluster_id:'124',count:0,display_name:'synthetic other person'}]};
  const dir = join(roots.owner, 'central-storage/voiceprints'); await mkdir(dir, {recursive:true});
  const path = join(dir, hash(JSON.stringify('paios.voiceprint.registry.v1')));
  await writeFile(path, cipher.seal(Buffer.from(JSON.stringify(document))));
  const settings = {id:'RQ-102-N15', roots, state_dir:join(temp,'state'), drive:join(temp,'drive'),
    capacity:{reserve_bytes:0,reserve_inodes:0,margin_bytes:2*1024**3},
    backup:{mode:'owner_declined',authorization:{quote:'synthetic',at:'synthetic',source:'synthetic'}},
    voice_command:[process.execPath,worker]};
  return {path, cipher, document, settings};
}

test('owner-declined reset preserves all owner and assistant training and unresolved clusters', async t => {
  const f = await fixture(t);
  const run = spawnSync('python3', ['-c', python, join(repo,'deploy/cloud')], {input:JSON.stringify(f.settings),encoding:'utf8'});
  assert.equal(run.status, 0, run.stderr);
  const result = JSON.parse(run.stdout);
  assert.equal(result.state, 'deleted');
  assert.equal(result.verification.keep_verified, true);
  assert.equal(result.voiceprint.owner_sets, 2);
  assert.equal(result.voiceprint.call_owner, 1);
  assert.equal(result.voiceprint.clusters, 124);
  assert.equal(result.voiceprint.assistant, 2);
  const after = JSON.parse(Buffer.from(f.cipher.open(await readFile(f.path))).toString());
  for (const key of ['owner_sets','call_owner','learned_owner','conversation_owner','assistant','clusters','next_number',
                     'face_model_space','face_baseline_space'])
    assert.deepEqual(after[key], (f.document as any)[key], key);
  assert.equal(after.face_people?.length ?? 0, 0);
});

test('a gateway with the old worker is refused during planning, before deletion', async t => {
  const f = await fixture(t);
  const before = await readFile(f.path);
  f.settings.voice_command = [process.execPath, '-e',
    'process.stdout.write(JSON.stringify({counts:{owner_sets:2},owner_sha256:"old",settings_sha256:"old"}))'];
  const script = `
import json,sys
sys.path.insert(0,sys.argv[1])
import data_reset
from data_reset_cold import Cold
s=json.loads(sys.stdin.read()); drive=s.pop('drive')
try: data_reset.plan(s,cold=Cold({'directory':drive}))
except ValueError as e: print(str(e))
else: print('accepted old worker')
`;
  const run = spawnSync('python3', ['-c', script, join(repo,'deploy/cloud')], {input:JSON.stringify(f.settings),encoding:'utf8'});
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), 'RESET_VOICEPRINT_WORKER_VERSION');
  assert.deepEqual(await readFile(f.path), before);
});

test('the reviewed historical encrypted registry and live registry are both classified and survive reset', async t => {
  const f = await fixture(t);
  const historical = join(f.settings.roots.owner, 'central-storage/voiceprints.n-20261018T100722Z');
  await mkdir(historical, {recursive:true});
  const path = join(historical, hash(JSON.stringify('paios.voiceprint.registry.v1')));
  const document = {...f.document, clusters:f.document.clusters.slice(0,100), face_people:[]};
  await writeFile(path, f.cipher.seal(Buffer.from(JSON.stringify(document))));
  const run = spawnSync('python3', ['-c', python, join(repo,'deploy/cloud')], {input:JSON.stringify(f.settings),encoding:'utf8'});
  assert.equal(run.status,0,run.stderr);
  const result = JSON.parse(run.stdout);
  const historicalPath = 'central-storage/voiceprints.n-20261018T100722Z/' + hash(JSON.stringify('paios.voiceprint.registry.v1'));
  const livePath = 'central-storage/voiceprints/' + hash(JSON.stringify('paios.voiceprint.registry.v1'));
  assert.equal(result.voices[historicalPath]?.owner_sets,2);
  assert.equal(result.voices[historicalPath]?.clusters,100);
  assert.equal(result.voices[historicalPath]?.assistant,2);
  assert.equal(result.voices[livePath]?.clusters,124);
  assert.equal(result.snapshot[historicalPath],true);
  assert.equal(result.snapshot[livePath],true);
  assert.equal(result.verification.keep_verified,true);
  const after = JSON.parse(Buffer.from(f.cipher.open(await readFile(path))).toString());
  for (const key of ['owner_sets','call_owner','learned_owner','conversation_owner','assistant','clusters'])
    assert.deepEqual(after[key],(document as any)[key],key);
});

test('unexpected content or an unreadable registry in the reviewed historical directory is refused at plan', async t => {
  const f = await fixture(t);
  const historical = join(f.settings.roots.owner, 'central-storage/voiceprints.n-20261018T100722Z');
  await mkdir(historical,{recursive:true});
  const unexpected = join(historical,'unknown');
  await writeFile(unexpected,'synthetic');
  const plan = `import json,sys; sys.path.insert(0,sys.argv[1]); import data_reset; s=json.loads(sys.stdin.read()); s.pop('drive'); data_reset.plan(s)`;
  const run = () => spawnSync('python3',['-c',plan,join(repo,'deploy/cloud')],{input:JSON.stringify(f.settings),encoding:'utf8'});
  const unknown = run();
  assert.notEqual(unknown.status,0);
  assert.match(unknown.stderr,/RESET_HISTORICAL_VOICEPRINT_UNKNOWN/);
  await rm(unexpected);
  const registry = join(historical,hash(JSON.stringify('paios.voiceprint.registry.v1')));
  await writeFile(registry,'invalid encrypted registry');
  const corrupt = run();
  assert.notEqual(corrupt.status,0);
  assert.match(corrupt.stderr,/RESET_VOICEPRINT_FAILED/);
  await rm(registry);
  await mkdir(registry);
  const directory = run();
  assert.notEqual(directory.status,0);
  assert.match(directory.stderr,/RESET_SPECIAL_FILE_REFUSED/);
  await rm(registry,{recursive:true});
  await rm(historical,{recursive:true});
  await mkdir(join(f.settings.roots.owner,'central-storage/voiceprints.n-unknown'));
  const unknownDirectory = run();
  assert.notEqual(unknownDirectory.status,0);
  assert.match(unknownDirectory.stderr,/RESET_HISTORICAL_VOICEPRINT_UNKNOWN/);
});

test('legacy registry and override settings survive the same worker projection', async t => {
  const f = await fixture(t);
  const {channel, ...legacyOwner} = f.document.owner_sets[0]!;
  const legacy = {schema:'paios.voiceprint.registry.v1',revision:4,next_number:125,owner:legacyOwner,
    clusters:f.document.clusters,assistant:f.document.assistant};
  await writeFile(f.path, f.cipher.seal(Buffer.from(JSON.stringify(legacy))));
  const request = {path:f.path,key_file:join(f.settings.roots.secrets,'voiceprint.key'),apply:true};
  const legacyRun = spawnSync(process.execPath,[worker],{input:JSON.stringify(request),encoding:'utf8'});
  assert.equal(legacyRun.status,0,legacyRun.stdout);
  const after = JSON.parse(Buffer.from(f.cipher.open(await readFile(f.path))).toString());
  for (const key of ['owner','clusters','assistant','next_number']) assert.deepEqual(after[key],(legacy as any)[key]);
  assert.equal(JSON.parse(legacyRun.stdout).partition_schema,'paios.rq102.voiceprint-partition.v2');
  const override = join(f.settings.roots.owner,'override.json');
  await writeFile(override,JSON.stringify({enabled:true,expires_at:42,enabled_by_device:'synthetic',failures:[1,2]}));
  const overrideRun = spawnSync(process.execPath,[worker],{input:JSON.stringify({...request,path:override,override:true}),encoding:'utf8'});
  assert.equal(overrideRun.status,0,overrideRun.stdout);
  assert.deepEqual(JSON.parse(await readFile(override,'utf8')),
    {failures:[],enabled:true,expires_at:42,enabled_by_device:'synthetic'});
});
