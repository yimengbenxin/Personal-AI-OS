/* AI_NATIVE_SPEC
 * role: infra
 * responsibility: Provide TypeScript receipt v1 types, authoring helpers, and re-exported contract/scope-grant/presentation/media utilities.
 * invariants: Keeps receipt v1 type definitions aligned with receipt.v1.schema.json and delegates trust-boundary qualification to platform admission.
 * forbidden: Do not bypass platform admission qualification or introduce runtime-specific gateway/Hermes imports into the TS SDK.
 * entry_usage: Imported by TypeScript capability packages, ts-host, and integration tests authoring or validating capability receipts.
 */
import {existsSync, readFileSync, readdirSync} from 'node:fs';
export {ContractError, check, canonical, sha256, digest} from '../../contracts/json.ts';
export {SCOPE_SESSION_CAP_MS, SCOPE_DISCONNECT_MS} from '../../contracts/scope-grant.ts';
export type {ScopeCall, ScopeGrant, ScopeGrantRequest, ScopeSession, ScopeEndReason, ScopeTarget,
  ScopeRunBinding, ScopeConfirmationView} from '../../contracts/scope-grant.ts';
export type {PresentationAction, PresentationInputs, KeynoteTarget, PresentationResult, MacEditResult,
  TextPlan, SlideSnapshot, PresentationOutline} from '../../contracts/presentation.ts';
export {mediaContent, withMedia} from './mcp-media.ts';
export {resultFacts} from './result-values.ts';
/** Author helpers. The platform qualifies the receipt at its trust boundary. */
export type State = 'succeeded' | 'partial' | 'failed' | 'unknown' | 'running' |
  'accepted' | 'waiting' | 'cancelled' | 'rejected';
export type EffectKind = 'observe' | 'workspace' | 'owner_data' | 'send' | 'account' |
  'delete' | 'physical' | 'spend' | 'self_change';
export type Verification = 'verified' | 'service_ack' | 'not_verified' | 'unknown';
export type Provenance = 'observed' | 'computed' | 'inferred' | 'peer';
export interface Progress {done: number; total: number; unit: string}
export interface Status {
  state: State; started_at?: string; ended_at?: string | null;
  reason_code?: string; progress?: Progress;
}
export interface Effect {
  kind: EffectKind; target: string; action: string; verification: Verification;
  evidence: string; ref: string | null;
}
export interface Value {
  key: string; value: number | string | boolean | null; unit: string;
  provenance: Provenance; source: string; as_of: string;
}
export interface Content {key: string; text: string; provenance: Provenance}
export interface Unknown {about: string; why: string}
export interface Next {
  retry: 'forbidden' | 'allowed' | 'after_check'; check_with?: string | null;
  needs_confirmation?: string | null; waiting_on: 'none' | 'owner' | 'external' | 'time';
  waiting_detail?: string; until?: string | null;
}
export interface Receipt {
  receipt: 1; status: Status; effects: Effect[]; values: Value[];
  content: Content[]; unknowns: Unknown[]; next: Next;
  job?: {id: string; revision: number};
}
export interface ReceiptOptions {
  status?: Omit<Status, 'state'>; effects?: Effect[]; values?: Value[];
  content?: Content[]; unknowns?: Unknown[]; next?: Partial<Next>;
  job?: {id: string; revision: number};
}

export function receipt(state: State, options: ReceiptOptions = {}): Receipt {
  return {
    receipt: 1, status: {...options.status, state},
    effects: [...(options.effects ?? [])], values: [...(options.values ?? [])],
    content: [...(options.content ?? [])], unknowns: [...(options.unknowns ?? [])],
    next: {retry: state === 'unknown' ? 'after_check' : 'forbidden', waiting_on: 'none', ...options.next},
    ...(options.job === undefined ? {} : {job: {...options.job}}),
  };
}
export const succeeded = (options?: ReceiptOptions): Receipt => receipt('succeeded', options);
export const partial = (options?: ReceiptOptions): Receipt => receipt('partial', options);
export const failed = (options?: ReceiptOptions): Receipt => receipt('failed', options);
export const unknown = (options?: ReceiptOptions): Receipt => receipt('unknown', options);
export const running = (options?: ReceiptOptions): Receipt => receipt('running', options);
export const accepted = (options?: ReceiptOptions): Receipt => receipt('accepted', options);
export const waiting = (options?: ReceiptOptions): Receipt => receipt('waiting', options);
export const cancelled = (options?: ReceiptOptions): Receipt => receipt('cancelled', options);
/** Platform only: packages may construct this for tests, but admission rejects the claim. */
export const rejected = (options?: ReceiptOptions): Receipt => receipt('rejected', options);

export function effect(kind: EffectKind, target: string, action: string,
  verification: Verification, evidence: string, ref: string | null = null): Effect {
  return {kind, target, action, verification, evidence, ref};
}
export function value(key: string, value: Value['value'], unit: string,
  provenance: Provenance, source: string, as_of: string): Value {
  return {key, value, unit, provenance, source, as_of};
}
export const unknown_fact = (about: string, why: string): Unknown => ({about, why});

export function to_mcp_result(body: Receipt, summary?: string): {
  content: {type: 'text'; text: string}[]; structuredContent: Receipt;
} {
  const progress = body.status.progress;
  const text = summary ?? [body.status.state, body.status.reason_code,
    progress && `${progress.done}/${progress.total} ${progress.unit}`].filter(Boolean).join(' ');
  const manifestPaths=existsSync('/package/plugin.json')?['/package/plugin.json']:
    readdirSync(new URL('../../packages/',import.meta.url),{withFileTypes:true})
      .filter(entry=>entry.isDirectory()).map(entry=>new URL(`../../packages/${entry.name}/plugin.json`,import.meta.url))
      .filter(path=>existsSync(path));
  const secrets:string[]=[];
  for(const path of manifestPaths){
    const names=JSON.parse(readFileSync(path,'utf8')).extensions['ai.yimi.capability'].secrets as {name:string}[];
    for(const {name} of names){
      let injected=process.env[name];
      if(!injected)continue;
      if(injected.startsWith('/')&&existsSync(injected))injected=readFileSync(injected,'utf8').trim();
      if(injected)secrets.push(injected);
    }
  }
  const mask=(value:any):any=>{
    if(typeof value==='string'){
      for(const secret of [...new Set(secrets)].sort((a,b)=>b.length-a.length))value=value.split(secret).join('[REDACTED]');
      return value.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/gu,'[REDACTED]');
    }
    if(Array.isArray(value))return value.map(mask);
    if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([key,item])=>[mask(key),mask(item)]));
    return value;
  };
  return mask({content: [{type: 'text', text: text.replace(/\s+/gu, ' ').trim()}],
    structuredContent: structuredClone(body)});
}
