import {IDENTIFIER_PATTERN} from '../contracts.ts';

const mutable = {text: {type:'string',minLength:1,maxLength:2000}, fire_at: {type:'string'}, cron: {type:'string'},
  time_zone: {type:'string'}, repeat: {type:'integer',minimum:1,maximum:1000}};
const exclusive = {not:{required:['fire_at'],anyOf:[{required:['cron']},{required:['repeat']}]}};

export const reminderTool = {
  name:'paios_reminder',
  description:'Owner fixed reminders. Use a future ISO fire_at with Z or explicit offset for one shot (64 active, synced to phone), '
    +'or a five-field cron with optional IANA time_zone and repeat count. Report only what the receipt confirms, including next fire time. Scheduling does not confirm delivery.',
  parameters:{type:'object' as const,required:['action'],additionalProperties:false as const,properties:{
    action:{enum:['list','create','update','pause','resume','remove']},reminder_id:{type:'string',pattern:IDENTIFIER_PATTERN},
    include_completed:{type:'boolean'},...mutable
  },oneOf:[
    {properties:{action:{const:'list'},include_completed:{}},additionalProperties:false},
    {properties:{action:{const:'create'},...mutable},additionalProperties:false,required:['text'],
      anyOf:[{required:['fire_at']},{required:['cron']}],...exclusive},
    {properties:{action:{const:'update'},reminder_id:{},...mutable},additionalProperties:false,required:['reminder_id'],
      anyOf:Object.keys(mutable).map(field=>({required:[field]})),...exclusive},
    {properties:{action:{enum:['pause','resume','remove']},reminder_id:{}},additionalProperties:false,required:['reminder_id']}
  ]}
};
