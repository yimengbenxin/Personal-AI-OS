import test from 'node:test';
import assert from 'node:assert/strict';
import {createComponentVoiceFrontend} from '../src/persistent-public-execution-owner.ts';
import {VIDU_COMPONENT_RULES,VIDU_GESTURE_TOOL} from '../src/vidu-call-session.ts';
import type {FrontSession} from '../src/voice-call-session.ts';

type Callbacks=Parameters<typeof createComponentVoiceFrontend>[1];
const callbacks:Callbacks={instructions:'Initial public scope.',instructionsFor:vision=>vision?'Camera available.':'Camera unavailable.',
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
  assert.equal(captured.delegationEnabled,true);assert.equal(captured.tools!.at(-1),VIDU_GESTURE_TOOL);
});

test('component keeps inherited immutable capabilities and wraps the current setter after frontend fallback',async()=>{
  const updates:{text:string;tools:unknown[]|undefined}[]=[];
  const live={...base(),continuous:true,vision:false,instructionsMutable:false};
  const qwen={...base(),vision:true,instructionsMutable:true,setInstructions:async(text:string,extra?:{tools?:unknown[]})=>{updates.push({text,tools:extra?.tools});}};
  const facade=Object.create(live) as FrontSession;
  facade.connect=async()=>{Object.setPrototypeOf(facade,qwen);};
  const wrapped=createComponentVoiceFrontend(()=>facade,callbacks,component);
  assert.equal(wrapped.instructionsMutable,false);assert.equal(wrapped.vision,false);assert.equal(wrapped.continuous,true);
  assert.equal(wrapped.setInstructions,undefined);await wrapped.connect();
  assert.equal(wrapped.instructionsMutable,true);assert.equal(wrapped.vision,true);assert.equal(wrapped.continuous,undefined);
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
