import {IDENTIFIER_PATTERN} from '../contracts.ts';

const mutable={
  prompt:{type:'string',minLength:1,maxLength:4000},title:{type:'string',minLength:1,maxLength:40},
  skills:{type:'array',maxItems:16,items:{type:'string'}},fire_at:{type:'string'},cron:{type:'string'},
  time_zone:{type:'string'},repeat:{type:'integer',minimum:1,maximum:1000}
};
const create={...mutable,paused:{type:'boolean'},build:{type:'boolean'},
  self_check:{type:'object',required:['id','source'],additionalProperties:false,
    properties:{id:{type:'string'},source:{type:'string'},title:{type:'string'},evidence_ref:{}}}};
const exclusive={not:{required:['fire_at'],anyOf:[{required:['cron']},{required:['repeat']}]}};

export const scheduledTaskTool={
  name:'paios_scheduled_task',
  description:'Schedule reasoning with prompt and a future ISO fire_at (Z or explicit offset) or five-field cron with optional IANA time_zone and repeat. '
    +'Workshop build=true requires a one-shot fire_at and no skills. Run queues the saved task. A completed trigger does not confirm execution.',
  parameters:{type:'object' as const,required:['action'],additionalProperties:false as const,properties:{
    action:{enum:['list','create','update','pause','resume','run','remove']},task_id:{type:'string',pattern:IDENTIFIER_PATTERN},
    include_completed:{type:'boolean'},...create
  },oneOf:[
    {properties:{action:{const:'list'},include_completed:{}},additionalProperties:false},
    {properties:{action:{const:'create'},...create},additionalProperties:false,required:['prompt'],
      anyOf:[{required:['fire_at']},{required:['cron']}],...exclusive,
      if:{required:['build'],properties:{build:{const:true}}},then:{required:['fire_at'],not:{required:['skills']}},
      else:{not:{required:['self_check']}}},
    {properties:{action:{const:'update'},task_id:{},...mutable},additionalProperties:false,required:['task_id'],
      anyOf:Object.keys(mutable).map(field=>({required:[field]})),...exclusive},
    {properties:{action:{enum:['pause','resume','run','remove']},task_id:{}},additionalProperties:false,required:['task_id']}
  ]}
};
