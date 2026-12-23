import type {Receipt, State} from '../../../../../../capability/sdk/ts/receipt.ts';
import type {Fact} from './ledger.ts';
import {displayUnit, renderFacts, receiptFacts,unitAliases,quantity,factText,projectFacts,MAX_RENDERED_FACTS,MAX_FACT_CHARACTERS,RENDER_LIMITS,truncateFact} from './renderer.ts';
import {splitProtectedSentences} from './text-split.ts';
import {resultFacts} from '../../../../../../capability/sdk/ts/receipt.ts';

// Send-completion phrases are succeeded claims for every capability.
const sendCompletion=['已发送', '已经发送', '发送成功', '已发出', '已经发出', '发出去了', '发过去了', '发好了', '已发给', '已经发给'];
// One lexicon per status class, independent of capability identity.
export const statusLexicon: Record<State, string[]> = {
  succeeded: ['办好了', '办完了', '办成了', '流程走完了', '关好了', '打开了', '已完成', '完成了', '全部完成', '已经完成', '已经成功', '成功了', '已记下', '记下了', '已保存', '保存好了', '已记录', '记住了', '留着了', '已关闭', '已打开', '已设置', '已连接',
    ...sendCompletion],
  partial: ['部分完成', '完成了一部分', '只完成了一部分', '只成了一半'],
  failed: ['失败了', '失败', '未办成', '没办成', '没成', '操作失败'],
  unknown: ['结果未知', '结果还不清楚', '结果尚未核实', '尚不清楚', '不能确认完成', '无法确认完成'],
  running: ['正在执行', '正在处理', '还在办', '还在做', '正在办'],
  accepted: ['已接收', '已受理', '尚未确认完成', '还没确认完成', '已提交', '提交成功', '接收成功'],
  waiting: ['正在等待', '还在等', '等待你', '等你扫码'],
  cancelled: ['已取消', '取消了'], rejected: ['已拦下', '被拦下', '没有执行'],
};
const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
const mentions=(text:string,label:string)=>{
  const at=text.indexOf(label);return at>=0&&!/[A-Za-z_.\[]/u.test(text[at+label.length]??'');
};
const sendWords=sendCompletion.map(escape).join('|');
// Only a negation or doubt directly on the send verb, or confirmation material sent to the owner, asserts no outcome.
const notSent=new RegExp(`(?:(?:没有|没能|并未|尚未|未)(?:能|被|成功)?|是否|可能|不确定|不能确认|无法确认|不知道|不清楚)(?:${sendWords})`,'gu');
const toOwner='(?:你|您)(?:的(?:手机|微信|邮箱))?',material='确认卡|确认请求|验证码';
const sendClaim=new RegExp(sendWords,'u');
// Delivery to the owner in the conversation (发给你) is not a send to a third party.
const toOwnerOnly=new RegExp(`(?:${sendWords})(?:给|到)?${toOwner}`,'u');
const confirmationCard=new RegExp(`(?:已经|已)?(?:发送给|发送到|发给|发到)${toOwner}(?:一张|一条|一个)?(?:${material})|`+
  `(?:${material})(?:已经|已)?(?:发送给|发送到|发给|发到)${toOwner}`,'gu');
const asserted = (text:string) => text.replace(/(?:不是|并非|没有|并未|不代表|不能说)[^，。；]{0,10}失败/gu,'').replace(notSent,'').replace(confirmationCard,'');
const uncertain=/不清楚|未知|不确定|尚未(?:核实|确认)|(?:无法|不能|未能)(?:核实|确认|判断)|没有[^，。；]*证据|是否[^，。；]*(?:未知|未核实|不清楚)/u;
const causal=/(?:因为|由于|导致|所以|因此|造成|之所以|原因(?:是|在于))/u;
const temporal=/(?:之前|之后|以前|以后|先于|晚于|早于|随后|顺序|先[^，。；]*后)/u;
const nonCompletion=/(?:没(?:有|能)?|未(?:能|曾)?)[\p{Script=Han}]{1,6}?(?:成|好)/gu;
export function auditAbsence(text:string,receipts:Receipt[]):CheckDecision['removed'] {
  if(receipts.some(receipt=>receipt.status.state==='succeeded'&&receipt.effects.some(effect=>
    ['observe','owner_data'].includes(effect.kind)&&['verified','service_ack'].includes(effect.verification))))return [];
  return splitProtectedSentences(text).filter(sentence=>
    /没有|没找到|未找到|找不到|不存在|查无|未发现/u.test(sentence)&&!/[？?]|有没有|是否|吗[。！!]?$/u.test(sentence)
  ).map(sentence=>({sentence,reasons:['absence_unproven']}));
}
const phrases = Object.entries(statusLexicon).flatMap(([state, words]) => words.map(word => ({state: state as State, word}))).sort((a, b) => b.word.length - a.word.length);
function statusClaims(text:string):State[] {
  let rest=asserted(text);const states:State[]=[];
  for(const {state,word} of phrases)if(rest.includes(word)){states.push(state);rest=rest.replaceAll(word,'');}
  return states;
}
function normalizeNumbers(text: string): string {
  return text.normalize('NFKC').replace(/(?<![这那])[零〇一二两三四五六七八九十百千万]+(?:点[零〇一二三四五六七八九]+)?(?=摄氏度|度|°C|%|台|个|次|份|项|处|分钟|小时|秒|元|米)/gu, token=>{
    const digits:Record<string,number>={零:0,〇:0,一:1,二:2,两:2,三:3,四:4,五:5,六:6,七:7,八:8,九:9};
    const [integer,fraction]=token.split('点');let total=0,section=0,current=0;
    for(const char of integer!) {
      if(char in digits){current=digits[char]!;continue;}
      const scale=({十:10,百:100,千:1000,万:10000} as Record<string,number>)[char]!;
      if(scale===10000){total+=(section+current)*scale;section=0;}else section+=(current||1)*scale;
      current=0;
    }
    return String(total+section+current)+(fraction?'.'+[...fraction].map(char=>digits[char]).join(''):'');
  });
}
export function factCarried(fact: Fact, text: string, outlet: 'text'|'voice', context:Fact[]=[fact]): boolean {
  const cleanFact = factText(fact, outlet);
  const truncatedFact = truncateFact(cleanFact);
  const cleanText = text.replace(/\s+/gu, ' ');
  if (cleanText.includes(cleanFact) || cleanText.includes(truncatedFact)) return true;
  if (truncatedFact.endsWith('（已截断）')) {
    const prefix = truncatedFact.slice(0, -'（已截断）'.length).trim();
    if (prefix && cleanText.includes(prefix)) return true;
  }
  if (fact.content && cleanText.includes(fact.content.replace(/\s+/gu, ' '))) return true;
  if (fact.summary) return false;
  if (fact.state) return (statusClaims(text).includes(fact.state)||fact.state==='failed'&&!uncertain.test(text)&&
    !/可能|也许|(?:不能|无法|不敢)说/u.test(text)&&[...text.matchAll(nonCompletion)].length>0) &&
    (!context.some(other=>other.labels?.some(label=>text.includes(label)))||!fact.labels?.length||fact.labels.some(label=>text.includes(label)));
  if (fact.value && fact.labels?.some(label=>mentions(text,label))) {
    if (typeof fact.value.value!=='number') {
      const tail=text.slice(text.indexOf(fact.value.key)+fact.value.key.length);
      const declared=/^(?:[:：=]|是|为)\s*(.*?)(?:[，。！？!?]|$)/u.exec(tail)?.[1]?.trim();
      const val = fact.value.value;
      return declared!==undefined&&(val===null?/^(?:未知|不清楚|null)$/u.test(declared):
        typeof val==='boolean'?(val?/^(?:是|true)$/u:/^(?:否|false)$/u).test(declared):
        (declared===val || declared===truncateFact(String(val))));
    }
    const suffixes=[...new Set([fact.value.unit,displayUnit(fact.value.unit),...Object.keys(unitAliases).filter(alias=>displayUnit(alias)===displayUnit(fact.value!.unit))])]
      .filter(suffix=>suffix!=='none'&&suffix!=='1'&&suffix!=='').sort((a,b)=>b.length-a.length);
    const measurement=suffixes.length ?
      new RegExp(`(?<![\\d.])([-+]?\\d+(?:\\.\\d+)?)\\s*(${suffixes.map(escape).join('|')})(?![\\d.A-Za-z%°])`,'gu') :
      /(?<![\d.])([-+]?\d+(?:\.\d+)?)(?![\d.A-Za-z%°])/gu;
    const expected=quantity(fact.value.value,fact.value.unit);
    return [...normalizeNumbers(text).matchAll(measurement)].some(match=>{
      const actual=quantity(Number(match[1]),match[2]??'');return actual.value===expected.value&&actual.unit===expected.unit;
    });
  }
  return false;
}
export interface CheckDecision {text: string; removed: {sentence: string; reasons: string[]}[]; fact_ids: string[]; facts: Fact[];
  missing_fact_ids:string[];deferred_fact_ids:string[];missing_summary:boolean}
/** Zero model calls. The output journal freezes both the decision and its receipt/novelty snapshot. */
export function checkReport(text: string, receipts: Receipt[], ownerInput: string, facts: Fact[], outlet: 'text'|'voice' = 'text', allFacts:Fact[]=facts.length?facts:receiptFacts(receipts),budget?:import('./renderer.ts').ReportBudget,retired:Fact[]=[]): CheckDecision {
  const values = receipts.flatMap(receipt => [...receipt.values,...receipt.content.flatMap(content=>{
    try{return resultFacts(JSON.parse(content.text),receipt.status.ended_at??'',content.key,false).values;}catch{return [];}
  })]);
  const projection=projectFacts(facts,outlet,budget),visibleIds=new Set(projection.visible.map(fact=>fact.id));
  const quantities=[...values,...allFacts.flatMap(fact=>[...(fact.value?[fact.value]:[]),...(fact.quantities??[])])];
  const novelIds=new Set(facts.map(fact=>fact.id));
  const units = [...new Set([...Object.keys(unitAliases), ...quantities.flatMap(value=>[value.unit,displayUnit(value.unit)]), '°C', '%', '元', '个', '次', '项', '秒', '分钟', '小时', '米', '公里', 'kg', 'mL'])].filter(u => Boolean(u) && u !== 'none' && u !== '1').sort((a, b) => b.length - a.length);
  const number = new RegExp(`[-+]?\\d+(?:[.,]\\d+)*(?:\\s*(?:${units.map(escape).join('|')}))?`, 'gu');
  const parseNumber = (token: string) => {
    const parts = /^([-+]?\d+(?:[.,]\d+)*)\s*(.*)$/u.exec(token)!;
    return quantity(Number(parts[1]!.replace(/,(?=\d{3}(?:\D|$))/gu, '')),parts[2]!);
  };
  const supplied = [...normalizeNumbers(ownerInput).matchAll(number)].map(match => parseNumber(match[0]));
  const older=/比较|对比|差异|区别|不同|变化|改了|变了|compare|difference/iu.test(ownerInput)?[]:retired.flatMap(fact=>
    fact.content&&[...fact.content].length>=3?[fact.content]:[]);
  const mentionsContent=(sentence:string,content:string)=>/^[A-Za-z0-9_.-]+$/u.test(content)?
    new RegExp(`(?<![A-Za-z0-9_])${escape(content)}(?![A-Za-z0-9_])`,'u').test(sentence):sentence.includes(content);
  const removed: CheckDecision['removed'] = [], kept: string[] = [],keptFacts:string[]=[],carriedIds=new Set<string>();
  let extra=MAX_RENDERED_FACTS-new Set(projection.visible.map(fact=>factText(fact,outlet))).size,hasNotice=false;
  const keepFact=(sentence:string,claimed:Fact[])=>{
    const ids=claimed.map(fact=>fact.id),line=sentence.trim();
    if(keptFacts.includes(line)||ids.length&&ids.every(id=>carriedIds.has(id))){removed.push({sentence,reasons:['duplicate_fact']});return;}
    const canonical=ids.some(id=>visibleIds.has(id));
    if([...line].length>MAX_FACT_CHARACTERS||!canonical&&extra<=0){removed.push({sentence,reasons:['fact_budget']});return;}
    if(!canonical)extra--;
    ids.forEach(id=>carriedIds.add(id));keptFacts.push(line);
  };
  for (const sentence of splitProtectedSentences(text)) {
    if (!sentence.trim()) continue;
    if(projection.notice&&sentence.trim()===projection.notice){hasNotice=true;continue;}
    // Typed system facts are bound to admitted evidence; free prose retains its checks.
    const systemFacts=allFacts.filter(fact=>(fact.summary||fact.kind!=='content')&&
      (factText(fact,outlet)===sentence.trim() || truncateFact(factText(fact,outlet))===sentence.trim()));
    if(systemFacts.length){
      if(systemFacts.some(fact=>novelIds.has(fact.id)))keepFact(sentence,systemFacts.filter(fact=>novelIds.has(fact.id)));
      else removed.push({sentence,reasons:['already_reported']});
      continue;
    }
    let normalized = normalizeNumbers(sentence.replace(/(?:不需要|不用|无需|不必|不会|不要|禁止|不能)[^，。；]{0,10}(?:再(?:次|来|做|办|试|执行)|重新(?:执行|操作|尝试)|重做|重试)(?:执行|操作|一次)*/gu,''));
    for(const key of [...new Set(values.map(value=>value.key))].sort((a,b)=>b.length-a.length))normalized=normalized.replaceAll(key,'');
    const stringValues = [...new Set([
      ...values.filter(v => typeof v.value === 'string' && v.value && !/^\d+$/u.test(v.value)).map(v => v.value as string),
      ...receipts.flatMap(r => r.content.map(c => {
        try { const parsed = JSON.parse(c.text); return typeof parsed === 'string' && !/^\d+$/u.test(parsed) ? parsed : ''; } catch { return !/^\d+$/u.test(c.text) ? c.text : ''; }
      })).filter(Boolean)
    ])].sort((a, b) => b.length - a.length);
    for (const valStr of stringValues) normalized = normalized.replaceAll(valStr, '');
    const reasons: string[] = [];
    if(older.some(content=>mentionsContent(sentence,content)&&!facts.some(current=>current.content?.includes(content)&&mentionsContent(sentence,current.content))))
      reasons.push('already_reported');
    const targetedValues=[...values,...allFacts.flatMap(fact=>fact.value?[fact.value]:[])].filter(value=>
      mentions(sentence,value.key) || (typeof value.value === 'string' && value.value && sentence.includes(value.value))
    );
    const clauses=sentence.split(/[，,；;]|但是|不过|但/u);
    if(clauses.some((clause,index)=>receipts.some(receipt=>receipt.unknowns.some(unknown=>
      !targetedValues.some(value=>value.key.startsWith(`${unknown.about}[`)&&(typeof value.value==='number'||typeof value.value==='boolean'))&&
      unknown.about.split(/[、与及和]/u).some(part=>{
        const letters=[...part.replace(/[^\p{L}\p{N}_]/gu,'')],scope=letters.map(escape).join('[^，。；,;]{0,4}');
        const exists=letters.some((_,index)=>{const pair=letters.slice(index,index+2).join('');return /^[\p{Script=Han}]{2}$/u.test(pair)&&
          new RegExp(`${escape(pair)}(?:上|里|中|的(?:内容|结果|显示)|(?:和[^，。；]{1,10})?当时[^，。；]{0,6}显示)`,'u').test(clause);});
        if(letters.length<2||!exists&&!new RegExp(scope,'iu').test(clause))return false;
        const presupposed=exists||new RegExp(`${scope}(?:了什么|的(?:内容|结果)|成什么样)`,'iu').test(clause);
        const question=(/是否|什么|何时|哪个|哪些|情况|内容|状态/u.test(clause)||
          /至于|关于/u.test(clause)&&!/了/u.test(clause))&&!/已|确实|曾经|正在/u.test(clause)&&uncertain.test(clauses[index+1]??'');
        return presupposed||!uncertain.test(clause)&&!question;
      })))&&!receipts.some(receipt=>receipt.content.some(content=>content.text.includes(clause.trim())) ||
        receipt.values.some(value=>typeof value.value==='string'&&value.value.includes(clause.trim())))))
      reasons.push('unknown_scope_claim');
    if(sentence.split(/[，,；;：:]/u).some(part=>{
      const clause=part.trim().replace(/[。！？!?]$/u,'');
      return !uncertain.test(clause)&&!/可能|也许|(?:不能|无法|不敢)说/u.test(clause)&&[...clause.replace(notSent,'').matchAll(nonCompletion)]
        .some(match=>{
          const subject=clause.slice(0,match.index).trim(),verb=match[0].replace(/^(?:没(?:有|能)?|未(?:能|曾)?)/u,'').replace(/[成好]$/u,'');
          const relevant=subject&&!/^(?:这次|本次|我)$/u.test(subject)?receipts.filter(receipt=>receipt.effects.some(effect=>effect.target===subject)||receipt.values.some(value=>value.key===subject)):
            receipts.length===1?receipts:[];
          return !statusLexicon.failed.includes(match[0])&&!(relevant.length&&relevant.every(receipt=>receipt.status.state==='failed'&&
            (verb==='完'||receipt.effects.some(effect=>effect.action.includes(verb)))));
        })&&
        !receipts.some(receipt=>receipt.content.some(content=>content.text.includes(clause)) ||
          receipt.values.some(value=>typeof value.value==='string'&&value.value.includes(clause)));
    }))reasons.push('outcome_unproven');
    if([...sentence.matchAll(/(核验|验证|检查|检测|审查|测试)(?:结果)?(?:也|都)?(?:已经|已)?(?:为|是)?(通过|合格)/gu)].some(match=>
      !/(?:未|没有|尚未|并未|不能说|无法断定|不代表|不是|并非|可能|也许)[^，。；]{0,10}$/u.test(sentence.slice(0,match.index))&&
      !allFacts.some(fact=>new RegExp(`${match[1]}(?:结果)?(?:也|都)?(?:已经|已)?(?:为|是)?\\s*[:：]?\\s*${match[2]}`,'u').test(factText(fact,outlet)))))reasons.push('outcome_unproven');
    if(causal.test(sentence)&&temporal.test(sentence)&&!receipts.some(receipt=>receipt.content.some(content=>content.text.includes(sentence.trim().replace(/[。！？!?]$/u,'')))))
      reasons.push('unsupported_causation');
    if(!uncertain.test(sentence)&&!/可能|也许/u.test(sentence)&&/(?:卡在|停在|停留在)[^，。；,;]{1,30}(?:环节|阶段|步骤)/u.test(sentence)&&
      !receipts.some(receipt=>receipt.content.some(content=>content.text.includes(sentence.trim().replace(/[。！？!?]$/u,'')))))reasons.push('stage_unproven');
    const longest=Math.max(0,...targetedValues.map(value=>value.key.length));
    const expected=targetedValues.length?targetedValues.filter(value=>value.key.length===longest):quantities;
    for(const value of targetedValues.filter(value=>value.key.length===longest)){
      const tail=sentence.slice(sentence.indexOf(value.key)+value.key.length);
      const declared=/^(?:[:：=]|是|为)\s*(.*?)(?:[，。！？!?]|$)/u.exec(tail)?.[1]?.trim();
      if(declared!==undefined&&(value.value===null&&!/未知|不清楚|null/u.test(declared)||
        typeof value.value==='boolean'&&/^(?:是|否|true|false)$/u.test(declared)&&/^(?:是|true)$/u.test(declared)!==value.value))reasons.push('value_conflict');
    }
    for (const match of normalized.matchAll(number)) {
      const claim = parseNumber(match[0]);
      const compatible = (expected: {value: number; unit: string}) => claim.value === expected.value && claim.unit === expected.unit;
      const isPairedIndex = ['', '个', '项', '次', 'count'].includes(claim.unit) && values.some(v => {
        const m = /\[(\d+)\]/u.exec(v.key);
        return m !== null && Number(m[1]) === claim.value && (
          (typeof v.value === 'string' && v.value && sentence.includes(v.value)) || (v.key && sentence.includes(v.key))
        );
      });
      if (!supplied.some(compatible) && !expected.some(value => typeof value.value === 'number' && compatible(quantity(value.value,value.unit))) && !isPairedIndex) reasons.push('unsupported_number');
    }
    const targeted = receipts.filter(receipt => receipt.effects.some(effect => sentence.includes(effect.target)) || receipt.values.some(value => sentence.includes(value.key)) ||
      receiptFacts([receipt]).some(fact=>fact.kind==='content'&&factText(fact,outlet)===sentence.trim()));
    const relevant = targeted.length ? targeted : receipts;
    // Consume longer phrases first: "尚未确认完成" must not turn into a succeeded claim.
    for (const state of statusClaims(sentence)) {
      if (!relevant.every(receipt => receipt.status.state === state || state === 'waiting' && receipt.next.waiting_on !== 'none')) reasons.push('status_conflict');
    }
    if(relevant.some(receipt=>receipt.next.retry==='forbidden')&&[...sentence.matchAll(/再(?:次|来|做|办|试|执行)|重新(?:执行|操作|尝试)|重做|重试/gu)].some(match=>{
      const before=sentence.slice(0,match.index).split(/[，,；;]/u).at(-1)!;
      return !/(?:不允许|未允许|不应|不用|无需|不必|不需要|不会|不能|不要|禁止)[^，。；]{0,10}$|没有(?:安排|计划|进行|尝试|要|在|直接)?$/u.test(before);
    }))reasons.push('retry_forbidden');
    // A send to a third party needs a send-class effect that the transport or a check acknowledged in this round.
    if (sendClaim.test(asserted(sentence)) && !toOwnerOnly.test(asserted(sentence)) && !relevant.some(receipt => receipt.effects.some(effect =>
        effect.kind === 'send' && ['verified', 'service_ack'].includes(effect.verification)))) reasons.push('effect_unproven');
    if (/已记下|记下了|已保存|保存好了|已记录|记住了|留着了/gu.test(sentence) && !relevant.some(receipt => receipt.effects.some(effect =>
        ['owner_data', 'workspace'].includes(effect.kind) && ['verified', 'service_ack'].includes(effect.verification)))) reasons.push('effect_unproven');
    const claimed=allFacts.filter(fact=>factCarried(fact,sentence,outlet,allFacts));
    if(claimed.length && claimed.every(fact=>!novelIds.has(fact.id)))reasons.push('already_reported');
    if (reasons.length) removed.push({sentence, reasons: [...new Set(reasons)]});
    else if(claimed.length||targetedValues.length&&([...normalized.matchAll(number)].length||targetedValues.some(value=>
      (sentence.includes(value.key)&&/^(?:[:：=]|是|为)/u.test(sentence.slice(sentence.indexOf(value.key)+value.key.length)))||(typeof value.value==='string'&&sentence.includes(value.value)))))
      keepFact(sentence,claimed.filter(fact=>novelIds.has(fact.id)));
    else kept.push(sentence);
  }
  const remaining=[...keptFacts,...kept].join('');
  const selected = projection.visible.filter(fact => !factCarried(fact,remaining,outlet,allFacts));
  const rendered = renderFacts(selected, outlet,budget);
  const missingSummary=!!projection.notice&&!hasNotice;
  const proposed = removed.length||selected.length||missingSummary ? [rendered,...keptFacts,projection.notice,kept.join('')].filter(Boolean).join(outlet === 'text' ? '\n' : '') : text;
  // A presentation budget never truncates a fact. Unspoken facts stay deferred until actually delivered.
  const result=budget&&[...proposed].length>budget.max_characters?renderFacts(facts,outlet,budget):proposed;
  const carried = facts.filter(fact => factCarried(fact,result,outlet,allFacts));
  return {text: result, removed, fact_ids: carried.map(fact => fact.id), facts: carried,
    missing_fact_ids:selected.map(fact=>fact.id),deferred_fact_ids:projection.deferred.map(fact=>fact.id),missing_summary:missingSummary};
}
