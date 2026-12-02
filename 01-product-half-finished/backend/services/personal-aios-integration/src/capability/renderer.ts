import {digest} from '../contracts.ts';
import type {Receipt, State} from '../../../../../../capability/sdk/ts/receipt.ts';
import type {Fact, ReceiptRecord} from './ledger.ts';
import {projectWorkItems} from './work-items.ts';

// Fixed fact-kind templates. Labels and contents come exclusively from the admitted receipt.
export const statusText: Record<State, [string, string]> = {
  succeeded: ['已完成。', '办好了。'], partial: ['部分完成。', '只完成了一部分。'],
  failed: ['未办成。', '这次没办成。'], unknown: ['结果尚未核实。', '结果还不清楚。'],
  running: ['正在执行。', '还在办。'], accepted: ['请求已接收，尚未确认完成。', '已接收，还没确认完成。'],
  waiting: ['正在等待。', '还在等。'], cancelled: ['已取消。', '已取消。'], rejected: ['请求被拦下，未执行。', '已拦下，没有执行。'],
};
const verification = {verified: '已核验', service_ack: '服务已确认', not_verified: '尚未核验', unknown: '核验结果未知'};
const qualifier = {observed:'',computed:'',inferred:'估计，',peer:'外部称，'};
const ownerLabel = (text:string) => /^[A-Za-z_][A-Za-z0-9_.:-]*$/u.test(text) ? '' : text;
export const unitAliases:Record<string,string>={'1':'',none:'',celsius:'°C','℃':'°C',摄氏度:'°C',度:'°C',percent:'%','％':'%',
  count:'个',次:'个',项:'个',处:'个',seconds:'秒',s:'秒',ms:'秒',milliseconds:'秒',minutes:'分钟',min:'分钟'};
export const displayUnit = (unit: string) => unitAliases[unit]??(['1','none',''].includes((unit||'').trim().toLowerCase())?'':unit);
export function quantity(value:number,unit:string):{value:number;unit:string}{
  return {value:['ms','milliseconds'].includes(unit)?value/1000:value,unit:displayUnit(unit)};
}
const shownValue=(value:Receipt['values'][number])=>{
  if(typeof value.value==='number'){const shown=quantity(value.value,value.unit);return `${shown.value}${shown.unit}`;}
  return value.value===null?'未知':value.value===true?'是':value.value===false?'否':value.value;
};
export const publicReceipt=(receipt:Receipt):Receipt=>{
  const {needs_confirmation:_,...next}=receipt.next;
  const content=receipt.status.reason_code==='confirmation_expired'&&!receipt.content.some(item=>item.key==='confirmation')?
    [...receipt.content,{key:'confirmation',text:'主人没有回应，确认已过期。',provenance:'observed' as const}]:receipt.content;
  return {...receipt,content,values:receipt.values.filter(value=>!['platform:owner-decision','platform:frozen-call'].includes(value.source)),next};
};
export const RENDER_LIMITS = {
  max_facts: 12,
  max_fact_length: 160,
  max_array_items: 5,
} as const;
export const MAX_RENDERED_FACTS = RENDER_LIMITS.max_facts;
export const MAX_FACT_CHARACTERS = RENDER_LIMITS.max_fact_length;

export function truncateFact(text: string, maxLength: number = RENDER_LIMITS.max_fact_length): string {
  const chars = [...text];
  if (chars.length <= maxLength) return text;
  const tag = '（已截断）';
  return chars.slice(0, Math.max(0, maxLength - [...tag].length)).join('') + tag;
}
function json(text:string):unknown{try{return JSON.parse(text);}catch{return undefined;}}
export function activitySentence(receipts:Receipt[],state:State):string {
  return state==='waiting'&&receipts.some(receipt=>receipt.next.waiting_on==='owner')?'等你确认。':statusText[state][1];
}
export function receiptFacts(receipts: Receipt[], origin?: string): Fact[] {
  const facts: Fact[] = [];
  const add = (kind: string, identity: unknown, text: string, voice = text, match: Partial<Fact> = {}) => {
    const rawContent = match.content ?? ([...text].length > RENDER_LIMITS.max_fact_length ? text : undefined);
    return facts.push({
      id: digest({kind, identity, origin: origin ?? null}),
      kind,
      text: truncateFact(text),
      voice: truncateFact(voice),
      ...match,
      ...(rawContent !== undefined ? {content: rawContent} : {})
    });
  };
  for (const raw of receipts) {
    const receipt=publicReceipt(raw),values=receipt.values;
    const roots=[...new Set(values.filter(value=>value.value!==null).map(value=>value.key.split(/[.\[]/u)[0]!.split('的')[0]!))];
    const valuesLabel=roots.length<=3&&[...roots.join('、')].length<=48?roots.join('、'):'';
    const targets = [...new Set(receipt.effects.map(effect => effect.target))].join('、')||valuesLabel;
    add('status', [targets, receipt.status.state, receipt.status.reason_code??null], statusText[receipt.status.state][0],
      statusText[receipt.status.state][1], {labels:targets?[targets]:[],state:receipt.status.state});
    if (receipt.status.progress) {
      const progress = receipt.status.progress;
      const done=quantity(progress.done,progress.unit),total=quantity(progress.total,progress.unit);
      add('progress', progress, `已完成 ${done.value}/${total.value} ${done.unit}。`,
        `${total.value}${total.unit}中完成了${done.value}${done.unit}。`,
        {quantities:[{value:progress.done,unit:progress.unit},{value:progress.total,unit:progress.unit}]});
    }
    for (const effect of receipt.effects) add('effect', effect,
      `${effect.target}${ownerLabel(effect.action)?`的${effect.action}`:''}，${verification[effect.verification]}。`);
    const arrays=new Map<string,Receipt['values']>();
    for (const value of values) {
      const indexed=/^(.*?)\[\d+\]/u.exec(value.key);
      if(indexed){const key=indexed[1]||'列表',group=arrays.get(key)??[];group.push(value);arrays.set(key,group);continue;}
      if(value.value===null&&receipt.values.length===1&&receipt.content.some(content=>json(content.text)===null))continue;
      // as_of proves freshness but does not turn an otherwise unchanged fact into a new fact.
      const {as_of: _, ...identity} = value;
      const detail=receipt.content.map(content=>json(content.text)).map(raw=>value.key.split('.').reduce<unknown>((row,key)=>
        row&&typeof row==='object'?(row as Record<string,unknown>)[key]:undefined,raw)).find(Array.isArray);
      add('value', detail===undefined?identity:{...identity,detail}, `${qualifier[value.provenance]}${value.key}：${shownValue(value)}。`,
        `${qualifier[value.provenance]}${value.key}是${shownValue(value)}。`, {labels:[value.key,value.key.split('的')[0]!],value});
    }
    for(const [key,group]of arrays){
      const count=new Set(group.map(value=>/\[(\d+)\]/u.exec(value.key)![1])).size,missing=group.filter(value=>value.value===null).length;
      const unknown=missing?`，其中${missing}个值未知`:'';
      const sampleItems: string[] = [];
      for (let i = 0; i < Math.min(count, RENDER_LIMITS.max_array_items); i++) {
        const direct = group.find(v => v.key === `${key}[${i}]`);
        if (direct && direct.value !== null) {
          sampleItems.push(String(shownValue(direct)));
        } else {
          const named = group.find(v => v.key === `${key}[${i}].name` || v.key === `${key}[${i}].title` || v.key === `${key}[${i}].label` || v.key === `${key}[${i}].filename`);
          if (named && named.value !== null) {
            sampleItems.push(String(shownValue(named)));
          } else {
            const subEntries = group.filter(v => v.key.startsWith(`${key}[${i}].`));
            if (subEntries.length === 1 && subEntries[0]!.value !== null) {
              sampleItems.push(String(shownValue(subEntries[0]!)));
            }
          }
        }
      }
      const samplePart = sampleItems.length ? `，前${sampleItems.length}项：${sampleItems.join('、')}` : '';
      const sampleVoice = sampleItems.length ? `，前${sampleItems.length}项是${sampleItems.join('、')}` : '';
      const first=group[0]!,value={...first,key,value:count,unit:'count',provenance:'computed' as const};
      add('value',group.map(({as_of:_,...value})=>value),`${key}：共${count}项${unknown}${samplePart}；详情已记录，可按需查看。`,
        `${key}共${count}项${unknown}${sampleVoice}，详情可再问。`,{labels:[key],value,summary:true,
          quantities:[{value:count,unit:'count'},...(missing?[{value:missing,unit:'count'}]:[])]});
    }
    for (const content of receipt.content){
      const raw=json(content.text);
      if(raw!==undefined&&typeof raw==='object'){
        if(receipt.values.length&&raw!==null){
          const values=new Set(receipt.values.filter(value=>value.source===content.key&&value.provenance===content.provenance)
            .map(value=>JSON.stringify([value.key,value.value])));
          const summaries=new Set(receipt.values.filter(value=>value.source===content.key&&value.unit==='count'&&value.provenance==='computed')
            .map(value=>JSON.stringify([value.key,value.value])));
          const pending:Array<[string,unknown]>=[['',raw]];let covered=true;
          while(pending.length&&covered){
            const [key,item]=pending.pop()!;
            if(item!==null&&typeof item==='object'){
              if(Array.isArray(item)&&summaries.has(JSON.stringify([key||'列表',item.length])))continue;
              for(const [name,child] of Object.entries(item))pending.push([Array.isArray(item)?`${key}[${name}]`:key?`${key}.${name}`:name,child]);
            }else covered=values.has(JSON.stringify([key,item]));
          }
          if(covered)continue;
        }
        const count=raw===null?0:Array.isArray(raw)?raw.length:Object.keys(raw).length;
        add('content',content,qualifier[content.provenance]+(raw===null?'返回内容未知。':
          `内容共${count}项，详情已记录，可按需查看。`),
          qualifier[content.provenance]+(raw===null?'返回内容未知。':`有${count}项内容，详情可再问。`),
          {summary:true,quantities:count?[{value:count,unit:'count'}]:[]});
      }else add('content',content,`${qualifier[content.provenance]}${typeof raw==='string'?raw:content.text}`,undefined,
        {content:typeof raw==='string'?raw:content.text});
    }
    for (const unknown of receipt.unknowns) if(unknown.why!==receipt.status.reason_code){
      const about=ownerLabel(unknown.about)||'结果';
      add('unknown', unknown, `${about}尚不清楚：${unknown.why}。`, `${about}还不清楚，${unknown.why}。`);
    }
    if (receipt.next.waiting_on !== 'none') {
      const detail=receipt.next.waiting_detail || ({owner: '在等你确认。', external: '在等外部结果。', time: '在等约定时间。'}[receipt.next.waiting_on]);
      add('next', receipt.next, /[。！？]$/u.test(detail)?detail:detail+'。');
    }
    if (receipt.next.retry === 'after_check') add('retry', [targets, receipt.next], '结果还不清楚，要先核实才能决定是否再试。');
    if (receipt.next.retry === 'allowed' && ['unknown','partial','failed'].includes(receipt.status.state))
      add('retry', [targets, receipt.next], '需要时可以再试一次。');
    if (receipt.next.retry === 'forbidden' && receipt.status.state === 'succeeded' && receipt.effects.length)
      add('retry', [targets, receipt.next], '这件事无需重复执行。', '不用再做一次。');
  }
  return [...new Map(facts.map(fact => [fact.id, fact])).values()];
}
/** Fresh calls are fresh observations/effects. Follow-ups reuse the same recorded call; jobs keep one causal identity. */
export function recordFacts(records:ReceiptRecord[],run:string):Fact[] {
  const facts=records.flatMap(record=>[...receiptFacts([record.receipt],record.receipt.job?`job:${record.receipt.job.id}`:digest([record.origin_run??run,record.call_id??record.id])),
    ...(record.superseded_by?[{id:digest({kind:'superseded',job:record.receipt.job?.id??null,by:record.superseded_by}),kind:'superseded',
      text:`这次结果已被 ${record.superseded_by.at} 的成功结果取代。`,voice:`这次结果已经被${record.superseded_by.at}那次成功的结果取代了。`}]:[])]);
  const items=projectWorkItems(records);
  if(items.length){const done=items.filter(item=>item.state==='succeeded').length,total=items.length;
    facts.push({id:digest({kind:'progress',items}),kind:'progress',text:`已核验 ${done}/${total} 处。`,voice:`${total}处中核验完成${done}处。`,
      quantities:[{value:done,unit:'count'},{value:total,unit:'count'}]});}
  return facts;
}
export interface ReportBudget {max_characters:number}
export const factText=(fact:Fact,outlet:'text'|'voice')=>fact[outlet].replace(/\s+/gu,' ').trim();
/** Display equality does not merge causal identities or acknowledge deferred details. */
export function projectFacts(facts:Fact[],outlet:'text'|'voice',budget?:ReportBudget):{visible:Fact[];deferred:Fact[];notice:string}{
  const priority=['superseded','status','effect','unknown','next','retry','progress','value','content'];
  const rank=(fact:Fact)=>budget?(['unknown','superseded'].includes(fact.kind)?0:fact.state&&['unknown','partial','failed','cancelled','rejected'].includes(fact.state)?1:
    fact.kind==='next'?2:fact.kind==='progress'?3:fact.kind==='status'?4:5):priority.indexOf(fact.kind);
  const unique=[...new Set([...facts].sort((a,b)=>rank(a)-rank(b)).map(fact=>truncateFact(factText(fact,outlet))))];
  const selected=new Set<string>();let used=0;
  for(const text of unique){const length=[...text].length;
    if(selected.size>=RENDER_LIMITS.max_facts||budget&&used+length+1>budget.max_characters-9)continue;
    selected.add(text);used+=length+1;}
  const visible=facts.filter(fact=>selected.has(truncateFact(factText(fact,outlet)))),deferred=facts.filter(fact=>!selected.has(truncateFact(factText(fact,outlet))));
  const notice=deferred.length?(budget?'其余详情可再问。':`共${unique.length}项事实，已记录；本次展示${selected.size}项，其余可按需查看。`):'';
  return {visible,deferred,notice};
}
export const renderFacts = (facts: Fact[], outlet: 'text'|'voice',budget?:ReportBudget) => {
  const projection=projectFacts(facts,outlet,budget);
  return [...new Set(projection.visible.map(fact=>truncateFact(factText(fact,outlet)))),projection.notice].filter(Boolean).join(outlet==='text'?'\n':'');
};
