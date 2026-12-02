import {autoEffectApproval} from '../effect-consent.ts';
import {value} from '../../../../../../capability/sdk/ts/receipt.ts';
import AjvModule from 'ajv/dist/2020.js';
import {readFileSync} from 'node:fs';
import {canonical, check, digest} from '../contracts.ts';
import type {StoragePort} from '../memory/storage-entry.ts';
import {unknown,rejected,to_mcp_result,type EffectKind} from '../../../../../../capability/sdk/ts/receipt.ts';
import {mediaContent} from '../../../../../../capability/sdk/ts/receipt.ts';
import {ReceiptLedger, type RunBinding, type ReceiptRecord, type ReceiptNotifications} from './ledger.ts';
import {validateReceipt} from './receipt.ts';
import {packageCatalog, type PackageTool} from './packages.ts';
import {recordFacts, projectFacts, publicReceipt, renderFacts, MAX_RENDERED_FACTS} from './renderer.ts';
import {checkReport} from './checker.ts';
import {NATIVE_TOOL_EFFECTS,nativeToolRefusal,type NativeToolPolicy} from './scope.ts';

const contract = JSON.parse(readFileSync(new URL('../../../../../../capability/contracts/gateway-api.v1.json', import.meta.url), 'utf8'));
const ajv = new AjvModule.default({strict: false});
const validators = Object.fromEntries(['decide', 'receipt', 'observe'].map((operation, index) => [operation,
  ajv.compile({components: contract.components, $ref: '#/components/schemas/' + ['PreToolCall', 'TransformToolResult', 'PostToolCall'][index]})]));
/** Calls the plugin still runs when the platform cannot answer (gateway-api UnavailableSafeCall). */
export const unavailableSafeCall = ajv.compile({components: contract.components, $ref: '#/components/schemas/UnavailableSafeCall'});
export interface GatewayCall {
  tool_name: string; args: Record<string, unknown>; task_id: string; session_id: string;
  tool_call_id: string; turn_id: string; api_request_id: string|null; middleware_trace?: object[];
  delegate_pool?:{capacity:number;active:string[];observed_at_ns:string};
  result?: unknown; status?: string; duration_ms?: number; error_type?: string|null; error_message?: string|null;
  preparation?:{input:Record<string,unknown>;resource:Record<string,unknown>};
  prepared?:{target?:string;task_type?:string;summary?:string;confirmation_content?:string;display_name?:string;
    preview_items?:string[];work_items?:import('../../../../../../capability/contracts/work-items.ts').WorkItem[]};
}
export interface GatewayBinding extends RunBinding {session_id?:string; child_id?:string|null; scope: string; invocation: 'interactive'|'background'|'cron';native?:NativeToolPolicy;ride_origin?:string;
  admission?:import('../admission.ts').AdmissionEntry;context?:import('../runtime.ts').ToolCall['context']}
export type GatewayDecision = {action: 'allow'} | {action: 'modify'; args: Record<string, unknown>} |
  {action: 'block'; message: string} | {action: 'approve'; message: string; rule_key: string} |
  {action:'queue';queue_id:string;position:number};
/** The platform's single consent authority, bound at composition; the gateway passes the manifest's class and target. */
export type GatewayConsent = (binding: GatewayBinding, call: GatewayCall, tool: PackageTool, effect: string, target: string) => Promise<GatewayDecision>;
const selected = (args: Record<string, unknown>, path: string|undefined): unknown =>
  path?.slice(2).split('.').reduce<unknown>((value, key) => (value as Record<string, unknown>|undefined)?.[key], args);
/** The class a manifest declares for this call: fixed per tool, or selected by one argument. */
export function toolEffect(tool: Pick<PackageTool,'effect'|'effect_by_arg'>, args: Record<string, unknown>): string|undefined {
  if (tool.effect) return tool.effect;
  const [path, classes] = Object.entries(tool.effect_by_arg!)[0]!;
  return classes[String(selected(args, path))];
}
export function structuredResult(raw: unknown): unknown {
  if (typeof raw === 'string') {try {raw = JSON.parse(raw);} catch {return null;}}
  if (raw && typeof raw === 'object') {
    const result = raw as Record<string, unknown>;
    if(validateReceipt(result))return result;
    const blocks=Array.isArray(result.content)?result.content.filter(block=>block?.type==='text').map(block=>block.text):[];
    let first:unknown=null;
    for(const child of [result.structuredContent,result.structured_content,result.result,...blocks]){
      const found=structuredResult(child);
      if(validateReceipt(found))return found;
      first??=found;
    }
    return result.structuredContent ?? result.structured_content ?? (result.receipt === 1 ? result : first);
  }
  return null;
}
/** Authenticated hook trust boundary. Admission remains the sole principal, scope and run authority. */
export class CapabilityGateway {
  readonly ledger: ReceiptLedger;
  readonly tools: Map<string, PackageTool>;
  private readonly consent: GatewayConsent;
  private readonly storage:StoragePort;
  constructor(storage: StoragePort, consent: GatewayConsent, tools: Map<string, PackageTool> = packageCatalog(),notifications:ReceiptNotifications={}) {
    this.storage=storage;this.ledger = new ReceiptLedger(storage,notifications);this.tools=tools;this.consent=consent;
  }
  private modelView(text:string):string {return text.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/gu,'[REDACTED]');}
  validate(operation: string, body: unknown): asserts body is GatewayCall {
    check(validators[operation]?.(body), 'CAPABILITY_GATEWAY_REQUEST_INVALID');
  }
  resolve(name:string):{identity:string;tool:PackageTool}|undefined {
    const direct=this.tools.get(name);
    if(direct)return {identity:name,tool:direct};
    for(const [identity,tool] of this.tools)if(tool.aliases?.includes(name))return {identity,tool};
  }
  /** Single authority for whether a tool is owner work: package manifest owner_facts, or native tool_effects outside observe/workspace. */
  isOwnerWorkTool(name:string):boolean {
    const resolved=this.resolve(name);
    if(resolved)return resolved.tool.owner_facts!==false;
    const effect=NATIVE_TOOL_EFFECTS.get(name);
    return effect!=='observe'&&effect!=='workspace';
  }
  catalog() {return {tools: [...new Set([...this.tools].flatMap(([name,tool])=>[name,...tool.aliases??[]]))]};}
  ownerRecords(records:ReceiptRecord[],includeResults=false):ReceiptRecord[]{
    return records.filter(record=>(!record.phase||record.preparation_result||includeResults&&record.phase==='result')&&
      record.owner_facts!==false&&this.isOwnerWorkTool(record.tool));
  }
  /** Provider wire definitions keep their bytes and order; admission supplies the policy. */
  modelTools<T extends Record<string,any>>(binding:Pick<GatewayBinding,'principal_id'|'scope'|'native'>,tools:readonly T[]):T[]{
    return tools.filter(definition=>{
      const name=definition.function?.name??definition.name;
      check(typeof name==='string'&&name.length>0,'CAPABILITY_TOOL_DEFINITION_INVALID');
      const resolved=this.resolve(name);
      return !nativeToolRefusal(binding,name,resolved?.tool)&&(!resolved||resolved.tool.scopes.includes(binding.scope)&&
        (!resolved.tool.principal_id||resolved.tool.principal_id===binding.principal_id));
    });
  }
  /** Read OUT's admitted/carried snapshot; actual publication retires facts without asserting device acknowledgement. */
  async report(binding:RunBinding){
    const records=this.ownerRecords(await this.ledger.current(binding));
    const facts=await this.ledger.novel(binding.principal_id,recordFacts(records,binding.run_id));
    const projection=projectFacts(facts,'text'),visible=new Set(projection.visible.map(fact=>fact.id));
    const refs=records.filter(record=>recordFacts([record],binding.run_id).some(fact=>visible.has(fact.id)))
      .slice(0,MAX_RENDERED_FACTS).map(record=>({receipt_ref:record.id,call_id:record.call_id??record.id,
        task_id:record.task_id,tool_call_id:record.tool_call_id,tool:record.tool,origin_run:record.origin_run??binding.run_id,
        ...(record.receipt.job?{job_id:record.receipt.job.id,job_revision:record.receipt.job.revision}:{})}));
    return {refs,deferred_count:projection.deferred.length,model_view:this.modelView(renderFacts(facts,'text'))};
  }
  async validateReport(binding:RunBinding,records:ReceiptRecord[],text:string,ownerInput:string,budget?:import('./renderer.ts').ReportBudget,historyRecords?:ReceiptRecord[]){
    records=this.ownerRecords(records);
    const receipts=records.map(record=>record.receipt),allFacts=recordFacts(records,binding.run_id);
    const history=recordFacts(this.ownerRecords(historyRecords??await this.ledger.records(binding)),binding.run_id);
    const unreported=new Set((await this.ledger.novel(binding.principal_id,[...allFacts,...history])).map(fact=>fact.id));
    const facts=allFacts.filter(fact=>unreported.has(fact.id)),retired=history.filter(fact=>!unreported.has(fact.id));
    return {text:checkReport(text,receipts,ownerInput,facts,'text',allFacts,budget,retired),
      voice:checkReport(text,receipts,ownerInput,facts,'voice',allFacts,budget,retired)};
  }
  invocation(call:GatewayCall,tool:PackageTool){
    const args={...call.args};
    for(const key of [...tool.context_inject??[],'owner_requested'])delete args[key];
    return digest([this.resolve(call.tool_name)?.identity??call.tool_name,args]);
  }
  async recordAdmittedJob(binding:RunBinding,call:GatewayCall):Promise<void>{
    const tool=this.resolve(call.tool_name)?.tool;
    if(!tool?.long_running||!tool.context_inject?.includes('job_id'))return;
    check(typeof call.args.job_id==='string'&&call.args.job_id.length>0,'CAPABILITY_JOB_BINDING_REQUIRED',403);
    await this.ledger.source(binding,`admitted-job:${call.args.job_id}`,true);
  }
  async decide(binding: GatewayBinding, call: GatewayCall): Promise<GatewayDecision> {
    const tool = this.resolve(call.tool_name)?.tool;
    if (!tool) return {action: 'allow'};
    if (!tool.scopes.includes(binding.scope)||tool.principal_id&&tool.principal_id!==binding.principal_id) return {action: 'block', message: '当前运行范围不能使用这项能力。'};
    const effect = toolEffect(tool, call.args);
    if (!effect) return {action: 'block', message: 'CAPABILITY_EFFECT_UNRESOLVED'};
    if (effect !== 'send' && effect !== 'spend' && effect !== 'self_change') return {action: 'allow'};
    const target = selected(call.args,tool.target);
    return this.consent(binding,call,tool,effect,typeof target==='string'&&target?target:tool.name);
  }
  async receipt(binding: GatewayBinding, call: GatewayCall) {
    const resolved=this.resolve(call.tool_name),native=resolved?undefined:NATIVE_TOOL_EFFECTS.get(call.tool_name);
    if(native){
      const nativeEffect=toolEffect(typeof native==='string'?{effect:native}:native,call.args);
      check(nativeEffect,'CAPABILITY_EFFECT_UNRESOLVED');
      await this.ledger.admit(binding,{...call,child_id:binding.child_id??null,owner_facts:false as const},unknown({
        status:{reason_code:'CAPABILITY_NATIVE_UNVERIFIED'},
        effects:[{kind:nativeEffect as EffectKind,target:'本次调用',action:'执行',verification:'not_verified',evidence:'',ref:null}],
        unknowns:[{about:'执行结果',why:'原生工具结果尚未核验'}]}));
      return {model_view:null};
    }
    let result=call.result;
    if(typeof result==='string'){try{result=JSON.parse(result);}catch{}}
    const structured=structuredResult(result);
    const checkout=!!structured&&typeof structured==='object'&&'external_checkout' in structured;
    const wire=result as {_multimodal?:boolean;content?:{type?:string}[]}|null;
    const passthrough=validateReceipt(structured)||!!(wire&&typeof wire==='object'&&
      (wire._multimodal||Array.isArray(wire.content)&&wire.content.some(block=>block?.type==='image_url')))||
      mediaContent(result).length>0;
    const pending=(await this.ledger.current(binding)).find(row=>row.call_id===digest([call.task_id,call.tool_call_id])&&row.phase);
    if(pending){
      check(pending.tool===(this.resolve(call.tool_name)?.identity??call.tool_name),'CAPABILITY_RECEIPT_REPLAY_CONFLICT',409);
      return passthrough&&!checkout?{model_view:null}:this.view(binding,pending);
    }
    check(resolved, 'CAPABILITY_TOOL_NOT_ENABLED', 404);
    const {tool,identity}=resolved;
    check(tool.scopes.includes(binding.scope), 'CAPABILITY_SCOPE_DENIED', 403);
    check(!tool.principal_id||tool.principal_id===binding.principal_id,'CAPABILITY_SCOPE_DENIED',403);
    const raw = call.status==='blocked'
      ? rejected({status:{reason_code:'CAPABILITY_PRE_DISPATCH_BLOCKED'},
        content:[{key:'拦截原因',text:call.error_message||'执行前检查已阻止本次调用',provenance:'observed'}]})
      : call.error_type || ['error','failed','timeout'].includes(call.status??'')
        ? unknown({status:{reason_code:'CAPABILITY_CALLBACK_UNCERTAIN'},
          unknowns:[{about:'执行结果',why:'工具回调未证明最终执行结果'}]})
        : structured ?? unknown({status: {reason_code: 'CAPABILITY_RESULT_UNAVAILABLE'},
          unknowns: [{about: '执行结果', why: '未取得有效回执'}]});
    const target=selected(call.args,tool.target),checkFor=call.args.check_for??call.args.job_id??call.args.idempotency_key??target;
    const approval=toolEffect(tool,call.args)==='send'?
      await autoEffectApproval(this.storage,binding.principal_id,binding.run_id,call.task_id,call.tool_call_id):undefined;
    const body=approval&&validateReceipt(raw)?{...raw,
      values:[...raw.values,value('approved_by',approval.approved_by,'key','observed','platform:effect-consent',approval.approved_at)]}:raw;
    const record = await this.ledger.admit(binding, {...call,tool_name:identity,package:tool.package,child_id:binding.child_id??null,
      ...(this.isOwnerWorkTool(identity)?{}:{owner_facts:false as const}),
      ...(typeof target==='string'?{target}:{}),
      ...(toolEffect(tool,call.args)==='observe'&&typeof checkFor==='string'?{check_for:checkFor}:{}),
      ...(tool.version_digest?{version_digest:tool.version_digest}:{}),
      ...(tool.package_version?{package_version:tool.package_version}:{}),invocation:this.invocation(call,tool),...approval}, body);
    return passthrough&&!checkout?{model_view:null}:this.view(binding,record);
  }
  /** A completed preparation uses the same result phase as a completed frozen call. */
  async preparationResult(binding:GatewayBinding,call:GatewayCall,result?:unknown):Promise<GatewayDecision|undefined>{
    const resolved=this.resolve(call.tool_name);check(resolved,'CAPABILITY_TOOL_NOT_ENABLED',404);
    const {tool,identity}=resolved;
    check(tool.scopes.includes(binding.scope)&&(!tool.principal_id||tool.principal_id===binding.principal_id),'CAPABILITY_SCOPE_DENIED',403);
    const invocation=this.invocation(call,tool);
    let record=(await this.ledger.current(binding)).find(row=>row.call_id===digest([call.task_id,call.tool_call_id])&&row.preparation_result);
    if(record)check(record.tool===identity&&record.invocation===invocation,'CAPABILITY_RECEIPT_REPLAY_CONFLICT',409);
    else if(result!==undefined){
      const target=selected(call.args,tool.target);
      record=await this.ledger.admit(binding,{...call,tool_name:identity,package:tool.package,phase:'result',preparation_result:true,invocation,
        ...(typeof target==='string'?{target}:{}),...(tool.version_digest?{version_digest:tool.version_digest}:{})},result);
    }
    return record?{action:'block',message:JSON.stringify(to_mcp_result(record.receipt))}:undefined;
  }
  private async view(binding:GatewayBinding,record:ReceiptRecord){
    const records=this.ownerRecords([record]);
    if(!records.length&&!record.phase)return {model_view:null};
    const facts = await this.ledger.novel(binding.principal_id, recordFacts(records,binding.run_id));
    const body=structuredClone(publicReceipt(record.receipt)) as typeof record.receipt&{external_checkout?:Record<string,unknown>};
    if(body.external_checkout){delete body.external_checkout.payment_url;delete body.external_checkout.qr_url;}
    return {model_view: this.modelView(renderFacts(facts, 'text') + '\n' + canonical(body) +
      (body.external_checkout?'\nreceipt_ref: '+record.id:''))};
  }
  async observe(binding: GatewayBinding, call: GatewayCall) {
    await this.receipt(binding,call);
    await this.ledger.observe(binding, digest([call.task_id, call.tool_call_id]),
      Object.fromEntries(Object.entries({task_id: call.task_id, tool_call_id: call.tool_call_id, status: call.status, duration_ms: call.duration_ms,
        error_type: call.error_type, error_message: call.error_message}).filter(([,value])=>value!==undefined)));
  }
}
/** Pending work first; uncertain outcomes outrank failures, then mixed terminal outcomes are partial. */
export function aggregateReceipts(records: Pick<ReceiptRecord, 'receipt'>[]): 'running'|'waiting'|'unknown'|'partial'|'failed'|'cancelled'|'succeeded' {
  const states = records.map(record => record.receipt.status.state);
  if (states.some(state => state === 'running' || state === 'accepted')) return 'running';
  if (states.includes('waiting')) return 'waiting';
  if (states.includes('unknown')) return 'unknown';
  if (states.includes('partial') || new Set(states.map(state => state === 'rejected' ? 'failed' : state)).size > 1) return 'partial';
  if (states.some(state => state === 'failed' || state === 'rejected')) return 'failed';
  if (states.includes('cancelled')) return 'cancelled';
  return 'succeeded';
}
