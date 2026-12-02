import {check} from '../../../services/personal-aios-integration/src/contracts.ts';

export interface CallHandoff {difficulty:string;intent:string;thinking?:'enabled'|'disabled'}
/** The realtime model owns this judgement; the host only validates and transports it. */
export const CALL_HANDOFF_TOOL={type:'function',name:'handoff_to_brain',
  description:'需要主脑读取或核对资料、处理外部事实、执行操作或诊断问题时调用。difficulty 简短说明交接原因。intent 保留主人的本次请求原话和关键条件。',
  parameters:{type:'object',properties:{difficulty:{type:'string',description:'简短说明难点或为什么需要主脑'},
    intent:{type:'string',description:'主人要完成什么，保留关键条件'}},
    required:['difficulty','intent'],additionalProperties:false}};
export function callHandoff(value:unknown):CallHandoff {
  const note=value as CallHandoff;
  check(note&&typeof note==='object'&&!Array.isArray(note)&&Object.keys(note).every(key=>['difficulty','intent','thinking'].includes(key))&&
    typeof note.difficulty==='string'&&note.difficulty.trim().length>0&&note.difficulty.length<=500&&
    typeof note.intent==='string'&&note.intent.trim().length>0&&note.intent.length<=4000&&
    (note.thinking===undefined||['enabled','disabled'].includes(note.thinking)),'CALL_HANDOFF_INVALID',422);
  return {difficulty:note.difficulty.trim(),intent:note.intent.trim(),...(note.thinking?{thinking:note.thinking}:{})};
}
