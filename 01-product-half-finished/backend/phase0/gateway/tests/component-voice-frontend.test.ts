import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createComponentVoiceFrontend} from '../src/persistent-public-execution-owner.ts';
import {VIDU_COMPONENT_RULES,VIDU_GESTURE_TOOL,loadActionNames} from '../src/vidu-call-session.ts';
import {createWireExtensions} from '../src/personal-aios-terminal-wire.ts';
import {createFormalWireAjv} from '../src/personal-aios-formal-text.ts';
import {RuntimeEventStore,installRuntimeEventStore} from '../../../services/personal-aios-integration/src/self-events.ts';
import type {BrainNote} from '../../../services/personal-aios-integration/src/voice/contracts.ts';
import type {FrontSession} from '../src/voice-call-session.ts';

type Callbacks=Parameters<typeof createComponentVoiceFrontend>[1];
const callbacks:Callbacks={instructions:'Initial public scope.',instructionsFor:(vision,duplex)=>duplex?'Duplex call.':vision?'Camera available.':'Camera unavailable.',
  conversation_mode:'chat',delegationEnabled:true,tools:[{name:'owner-tool'}],onEvent:()=>{}};
const component={enabled:true,avatar:()=>true,action:()=>({sent:true})};
const base=():FrontSession=>({connect:async()=>{},appendAudio:()=>{},respond:async()=>{},context:async()=>{},close:()=>{}});

test('component authority composes both direct and capability-selected initial instructions',()=>{
  let captured!:Callbacks;
  createComponentVoiceFrontend(input=>{captured=input as Callbacks;return base();},callbacks,component);
  assert.match(captured.instructions,/Initial public scope/);assert.ok(captured.instructions.includes(VIDU_COMPONENT_RULES));
  for(const vision of [true,false]){
    const text=captured.instructionsFor!(vision);assert.match(text,vision?/Camera available/:/Camera unavailable/);
    assert.ok(text.includes(VIDU_COMPONENT_RULES));assert.match(text,/数字人已打开/);
  }
  assert.match(captured.instructionsFor!(false,true),/^Duplex call\./);
  assert.equal(captured.delegationEnabled,true);assert.equal(captured.tools!.at(-1),VIDU_GESTURE_TOOL);
});

test('component keeps inherited immutable capabilities and wraps the current setter after frontend fallback',async()=>{
  const updates:{text:string;tools:unknown[]|undefined}[]=[];
  const notes:BrainNote[]=[];
  const live={...base(),continuous:true,vision:false,instructionsMutable:false,note:async(note:BrainNote)=>{notes.push(note);}};
  const qwen={...base(),vision:true,instructionsMutable:true,setInstructions:async(text:string,extra?:{tools?:unknown[]})=>{updates.push({text,tools:extra?.tools});}};
  const facade=Object.create(live) as FrontSession;
  facade.connect=async()=>{Object.setPrototypeOf(facade,qwen);};
  const wrapped=createComponentVoiceFrontend(()=>facade,callbacks,component);
  const note={id:'note-result',kind:'result',text:'处理完成。',task:'delegation',behind:true} as const;
  await wrapped.note!(note);assert.deepEqual(notes,[note]);
  assert.equal(wrapped.instructionsMutable,false);assert.equal(wrapped.vision,false);assert.equal(wrapped.continuous,true);
  assert.equal(wrapped.setInstructions,undefined);await wrapped.connect();
  assert.equal(wrapped.instructionsMutable,true);assert.equal(wrapped.vision,true);assert.equal(wrapped.continuous,undefined);
  assert.equal(wrapped.note,undefined);
  await wrapped.setInstructions!('Updated public scope.',{tools:[{name:'fresh-tool'}]});
  assert.ok(updates[0]!.text.includes(VIDU_COMPONENT_RULES));assert.match(updates[0]!.text,/数字人已打开/);
  assert.deepEqual(updates[0]!.tools,[{name:'fresh-tool'},VIDU_GESTURE_TOOL]);
});

test('component restores the previous mode and tools when a frontend update fails',async()=>{
  const updates:{text:string;tools:unknown[]|undefined}[]=[];
  const front={...base(),setInstructions:async(text:string,extra?:{tools?:unknown[]})=>{
    if(text==='Rejected thinking scope.')throw Error('FIXTURE_UPDATE_REJECTED');updates.push({text,tools:extra?.tools});}};
  const wrapped=createComponentVoiceFrontend(()=>front,callbacks,component);
  await assert.rejects(wrapped.setInstructions!('Rejected thinking scope.',{conversation_mode:'thinking',tools:[{name:'rejected-tool'}]}),/FIXTURE_UPDATE_REJECTED/);
  await wrapped.setInstructions!('Restored public scope.');
  assert.ok(updates[0]!.text.includes(VIDU_COMPONENT_RULES));assert.deepEqual(updates[0]!.tools,[{name:'owner-tool'},VIDU_GESTURE_TOOL]);
});

test('avatar action library names appear in rules and gesture tool only while avatar is open',async()=>{
  let open=true,captured!:Callbacks;const updates:{text:string;tools:unknown[]|undefined}[]=[];
  const front={...base(),setInstructions:async(text:string,extra?:{tools?:unknown[]})=>{updates.push({text,tools:extra?.tools});}};
  const wrapped=createComponentVoiceFrontend(input=>{captured=input as Callbacks;return front;},callbacks,
    {...component,avatar:()=>open,actions:()=>['跳一小段舞','比心']});
  assert.match(captured.instructions,/跳一小段舞、比心/);assert.match(captured.instructionsFor!(false),/跳一小段舞、比心/);
  const initialGesture=captured.tools!.at(-1) as {name:string;description:string};
  assert.equal(initialGesture.name,'avatar_gesture');assert.match(initialGesture.description,/跳一小段舞、比心/);
  open=false;await wrapped.setInstructions!('Voice only.');
  assert.equal(updates[0]!.text.includes(VIDU_COMPONENT_RULES),false);
  assert.equal(updates[0]!.text.includes('跳一小段舞'),false);
  assert.deepEqual(updates[0]!.tools,[{name:'owner-tool'}]);
  open=true;await wrapped.setInstructions!('Avatar reopened.');
  assert.ok(updates[1]!.text.includes(VIDU_COMPONENT_RULES));assert.match(updates[1]!.text,/跳一小段舞、比心/);
  assert.match((updates[1]!.tools!.at(-1) as {description:string}).description,/跳一小段舞、比心/);
});

test('loadActionNames caches per library and degrades to empty with a stage error event on failure',async t=>{
  let calls=0;
  const okFetch=(async(input:Parameters<typeof fetch>[0],init?:Parameters<typeof fetch>[1])=>{
    calls++;assert.equal(String(input),'https://renderer.invalid/live/v1/action-libraries/lib-1/actions?pager.page=0&pager.pagesz=100');
    assert.equal((init?.headers as Record<string,string>).Authorization,'Token k1');
    return Response.json({items:[{name:'跳一小段舞'},{name:'比心'},{name:'跳一小段舞'}]});
  }) as typeof fetch;
  assert.deepEqual(await loadActionNames('lib-1',{baseUrl:'https://renderer.invalid',apiKey:'k1',fetch:okFetch}),['跳一小段舞','比心']);
  assert.deepEqual(await loadActionNames('lib-1',{baseUrl:'https://renderer.invalid',apiKey:'k1',fetch:okFetch}),['跳一小段舞','比心']);
  assert.equal(calls,1);
  const dir=await mkdtemp(join(tmpdir(),'paios-action-lib-')),store=new RuntimeEventStore({directory:dir}),uninstall=installRuntimeEventStore(store);
  t.after(async()=>{uninstall();await store.close();});
  let failures=0;
  const failFetch=(async()=>{failures++;return new Response('down',{status:503});}) as typeof fetch;
  assert.deepEqual(await loadActionNames('lib-fail',{baseUrl:'https://renderer.invalid',apiKey:'k1',fetch:failFetch,callId:'call-1'}),[]);
  assert.deepEqual(await loadActionNames('lib-fail',{baseUrl:'https://renderer.invalid',apiKey:'k1',fetch:failFetch,callId:'call-1'}),[]);
  assert.equal(failures,2,'failed lookups are not pinned in cache');
  await store.flush();
  const events=await store.read();
  assert.ok(events.some(event=>event.vidu_component_stage==='action_library_failed'&&event.level==='ERROR'&&String(event.message).includes('HTTP_503')));
});

test('wire extension reserved declaration falls back to ordinary queue when it throws',()=>{
  const ajv=createFormalWireAjv();
  const extensions=createWireExtensions([{
    inputs:{probe:{definition:{type:'object',required:['operation'],properties:{operation:{const:'probe'}},additionalProperties:false},error:'PROBE_INVALID',
      reserved:()=>{throw new Error('BAD_PREDICATE');}}},
    outputs:{},handle:async()=>{}
  }],{schema:'test.v1',inputs:{},outputs:{}},schema=>ajv.compile(schema));
  assert.equal(extensions.reserved({operation:'probe'}),false);
});
