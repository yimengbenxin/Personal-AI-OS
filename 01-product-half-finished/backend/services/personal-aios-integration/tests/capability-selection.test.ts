import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,mkdir,realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {PosixStorage} from '../src/storage.ts';
import {CapabilityGateway} from '../src/capability/gateway.ts';
import {EnabledPackages} from '../src/capability/registry/selection.ts';
import {BundledPackages} from '../src/capability/registry/bundled.ts';
import {packageCatalog} from '../src/capability/packages.ts';
import {CapabilityRegistry,readPackage} from '../src/capability/registry/registry.ts';
import type {PackageVersion,ContractEvidence} from '../src/capability/registry/interfaces.ts';
import type {HermesClient} from '../src/hermes-client.ts';
import {digest} from '../src/contracts.ts';
import {succeeded,to_mcp_result} from '../../../../../capability/sdk/ts/receipt.ts';

const context={principal_id:'owner',run_id:'fixture',scope:'owner'};
async function fixture(t:test.TestContext){
  const root=await realpath(await mkdtemp(join(tmpdir(),'package-selection-')));
  const storage=new PosixStorage(join(root,'storage')),gateway=new CapabilityGateway(storage,async()=>({action:'allow'}),new Map());
  t.after(async()=>{await storage.close();await rm(root,{recursive:true,force:true});});
  let host:PackageVersion[]=[],syncFails=false;
  const native={capability:async(operation:string,body:any)=>{
    if(operation==='package-list')return {tools:[],managed_packages:[]};
    if(operation==='package-activate'){
      if(body.sync&&syncFails)throw Error('fixture host sync failed');
      host=body.sync?body.versions:[...host.filter(row=>row.name!==body.name),...(body.next?[body.next]:[])];
    }
    return {};
  }} as HermesClient;
  const owner=new EnabledPackages(storage,gateway,native),registryRoot=join(root,'registry');await mkdir(registryRoot);
  const evidence:ContractEvidence={success:true,errors:[],cases:['fake','server'].map(implementation=>({implementation,
    tool:'sample',args:{},result:to_mcp_result(succeeded()),writes:[],network:[]}))};
  const registry=new CapabilityRegistry(registryRoot,owner,{check:async()=>evidence,health:async()=>true},
    {outcomes:async()=>({total:0,failed:0,unknown:0})},{hub:async()=>[],mcp:async()=>[]});
  const files=await readPackage(fileURLToPath(new URL('../../../../../capability/templates/yimi-capability-template',import.meta.url)));
  const first=await registry.check(context,files);await registry.publish(context,first.candidate_id);
  const manifest=JSON.parse(files['plugin.json']!);manifest.version='0.2.0';files['plugin.json']=JSON.stringify(manifest);
  const next=await registry.check(context,files),selectionPath=join(root,'storage','capability-packages',digest('owner'));
  const disk=async()=>JSON.parse(await readFile(selectionPath,'utf8')).versions as PackageVersion[];
  const sync=(storage as any).syncDirectory.bind(storage);let mode:'once'|'persistent'|null=null,tripped=0,durable=0;
  t.mock.method(storage as any,'syncDirectory',async(directory:string)=>{
    if(mode&&directory===join(root,'storage','capability-packages')&&(await disk())[0]?.digest===next.digest){
      tripped++;if(mode==='once')mode=null;throw Object.assign(Error('fixture directory fsync failed'),{code:'EIO'});
    }
    await sync(directory);
    if(directory===join(root,'storage','capability-packages')&&(await disk())[0]?.digest===next.digest)durable++;
  });
  return {owner,gateway,registry,next,disk,storage,native,host:()=>host,fail:(value:'once'|'persistent'|null)=>{mode=value;},
    failHost:(value:boolean)=>{syncFails=value;},tripped:()=>tripped,durable:()=>durable};
}

test('credentialed bundled packages follow the host selection after key changes and restart',async t=>{
  const root=await mkdtemp(join(tmpdir(),'bundled-selection-')),storage=new PosixStorage(root);
  t.after(async()=>{await storage.close();await rm(root,{recursive:true,force:true});});
  const gateway=new CapabilityGateway(storage,async()=>({action:'block',message:'confirmation required'}),
    packageCatalog({enabled:['didi'],gateway:['didi']}));
  let active:string[]=[];
  const native={capability:async()=>({tools:active,managed_packages:['didi','amap','luckin']})} as unknown as HermesClient;
  const bundled=new BundledPackages(gateway,native),authority=new EnabledPackages(storage,gateway,native,bundled);
  await bundled.ensure(['mcp__didi__didi_query']);
  assert.equal(gateway.resolve('mcp__didi__didi_query'),undefined);
  assert.deepEqual(await authority.installed('owner'),[]);
  active=['mcp__didi__didi_query','mcp__amap__amap_query','mcp__amap__amap_personal_map','mcp__luckin__luckin_query'];
  await bundled.ensure(['mcp__luckin__luckin_query']);
  const decision=await gateway.decide({principal_id:'owner',run_id:'run',scope:'owner',invocation:'interactive'},
    {tool_name:'mcp__luckin__luckin_query',args:{operation:'prepareOrder'},task_id:'task',session_id:'session',
      tool_call_id:'call',turn_id:'turn',api_request_id:null});
  assert.equal(decision.action,'block');
  assert.deepEqual((await authority.installed('owner')).map(row=>row.name).sort(),['amap','didi','luckin']);
  assert.equal(gateway.resolve('mcp__didi__didi_query')?.tool.effect,'observe');
  active=['mcp__amap__amap_query','mcp__amap__amap_personal_map'];
  await bundled.ensure(['mcp__didi__didi_query']);
  assert.equal(gateway.resolve('mcp__didi__didi_query'),undefined);
  assert.deepEqual((await authority.installed('owner')).map(row=>row.name),['amap']);
  assert.equal(gateway.resolve('mcp__didi__didi_query'),undefined);
});

test('host-selected Mac phone enters the gateway when absent from the rendered selection',async t=>{
  const root=await mkdtemp(join(tmpdir(),'bundled-phone-')),storage=new PosixStorage(root);
  t.after(async()=>{await storage.close();await rm(root,{recursive:true,force:true});});
  const gateway=new CapabilityGateway(storage,async()=>({action:'allow'}),new Map());
  const native={capability:async()=>({tools:['mcp__phone__phone_task','mcp__phone__phone_control_link'],
    managed_packages:['phone']})} as unknown as HermesClient;
  await new BundledPackages(gateway,native).ensure(['mcp__phone__phone_task','mcp__phone__phone_control_link']);
  assert.equal(gateway.resolve('mcp__phone__phone_task')?.tool.package,'phone');
  assert.equal(gateway.resolve('mcp__phone__phone_control_link')?.tool.package,'phone');
});

test('registry recovery does not require the package host to be running',async t=>{
  const f=await fixture(t),capability=f.native.capability.bind(f.native);
  f.native.capability=async(operation,body)=>{
    if(operation==='package-list')throw Error('host not started');
    return capability(operation,body);
  };
  await f.registry.recover();
});

test('post-rename fsync error reconciles selection, host and projection before unchanged publish retry',async t=>{
  const f=await fixture(t);f.fail('once');
  await assert.rejects(f.registry.publish(context,f.next.candidate_id),/fixture directory fsync failed/);
  assert.equal(f.tripped(),1);assert.equal((await f.disk())[0]!.digest,f.next.digest,'rename really committed new bytes');
  assert.ok(f.durable()>0,'readback alone cannot establish directory durability');
  assert.equal(f.host()[0]!.digest,f.next.digest,'host follows the read-back selection');
  assert.deepEqual([...f.gateway.tools.values()].map(tool=>tool.version_digest),[f.next.digest]);
  assert.equal((await f.registry.publish(context,f.next.candidate_id)).changed,false);
  assert.equal(f.host()[0]!.digest,f.next.digest);
  const reopened=new CapabilityGateway(f.storage,async()=>({action:'allow'}),new Map());
  await new EnabledPackages(f.storage,reopened,f.native).recover();
  assert.deepEqual([...reopened.tools.values()].map(tool=>tool.version_digest),[f.next.digest]);
});

for(const failure of ['fsync','host'] as const)test(`unresolved ${failure} recovery blocks package use until the same selection can be synchronized`,async t=>{
  const f=await fixture(t);f.fail(failure==='fsync'?'persistent':'once');f.failHost(failure==='host');
  await assert.rejects(f.registry.publish(context,f.next.candidate_id));
  assert.equal((await f.disk())[0]!.digest,f.next.digest);
  assert.equal(f.gateway.tools.size,0,'uncertain transports must not remain callable');
  await assert.rejects(f.owner.enabled('owner'));
  f.fail(null);f.failHost(false);
  assert.equal((await f.owner.enabled('owner'))[0]!.digest,f.next.digest);
  assert.equal(f.host()[0]!.digest,f.next.digest);
  assert.deepEqual([...f.gateway.tools.values()].map(tool=>tool.version_digest),[f.next.digest]);
  assert.equal((await f.registry.publish(context,f.next.candidate_id)).changed,false);
});
