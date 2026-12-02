import {Ajv,type ValidateFunction} from 'ajv';
import {ContractError} from './contracts.ts';
import type {ModelProtocol} from './model-settings-contract.ts';

// Output field names are data. Only schema declarations, never arbitrary transport options, enter this map.
const schemaRef={$ref:'#/definitions/outputSchema'};
const schemaMap={type:'object',additionalProperties:schemaRef};
// Example and constraint values are literals: a scalar or an array of scalars, never an object that could carry anything.
const scalar={type:['string','number','boolean','null']},literal={anyOf:[scalar,{type:'array',items:scalar}]};
const outputSchema={anyOf:[{type:'boolean'},{type:'object',additionalProperties:false,properties:{
  type:{anyOf:[{enum:['object','array','string','number','integer','boolean','null']},
    {type:'array',minItems:1,uniqueItems:true,items:{enum:['object','array','string','number','integer','boolean','null']}}]},
  properties:schemaMap,patternProperties:schemaMap,$defs:schemaMap,definitions:schemaMap,
  required:{type:'array',uniqueItems:true,items:{type:'string'}},additionalProperties:schemaRef,items:schemaRef,
  anyOf:{type:'array',minItems:1,items:schemaRef},oneOf:{type:'array',minItems:1,items:schemaRef},allOf:{type:'array',minItems:1,items:schemaRef},
  $ref:{type:'string',pattern:'^#(?:/|$)'},title:{type:'string'},description:{type:'string'},
  enum:{type:'array',minItems:1,uniqueItems:true,items:scalar},const:literal,default:literal,
  minimum:{type:'number'},maximum:{type:'number'},exclusiveMinimum:{type:'number'},exclusiveMaximum:{type:'number'},multipleOf:{type:'number',exclusiveMinimum:0},
  minLength:{type:'integer',minimum:0},maxLength:{type:'integer',minimum:0},pattern:{type:'string'},format:{type:'string'},
  minItems:{type:'integer',minimum:0},maxItems:{type:'integer',minimum:0},uniqueItems:{type:'boolean'},
  minProperties:{type:'integer',minimum:0},maxProperties:{type:'integer',minimum:0},
}}]};
const jsonSchema={type:'object',additionalProperties:false,required:['name','schema'],properties:{
  name:{type:'string',minLength:1,maxLength:64,pattern:'^[A-Za-z0-9_-]+$'},description:{type:'string'},strict:{type:'boolean'},schema:schemaRef}};
const responseFormat={oneOf:[{type:'object',additionalProperties:false,required:['type'],properties:{type:{enum:['text','json_object']}}},
  {type:'object',additionalProperties:false,required:['type','json_schema'],properties:{type:{const:'json_schema'},json_schema:jsonSchema}}]};
const probability={type:'number',minimum:0,maximum:1},positiveInteger={type:'integer',minimum:1};
const chat={thinking_budget:positiveInteger,enable_thinking:{type:'boolean'},response_format:responseFormat,
  top_p:probability,top_k:positiveInteger,seed:{type:'integer'},logprobs:{type:'boolean'},top_logprobs:{type:'integer',minimum:0,maximum:20},
  frequency_penalty:{type:'number',minimum:-2,maximum:2},presence_penalty:{type:'number',minimum:-2,maximum:2},
  stop:{anyOf:[{type:'string'},{type:'array',maxItems:4,items:{type:'string'}}]}};
const responseTextFormat={type:'object',additionalProperties:false,
  required:['type'],properties:{type:{enum:['text','json_schema']},...jsonSchema.properties},
  if:{properties:{type:{const:'json_schema'}}},then:{required:['name','schema']}};
const responses={text:{type:'object',additionalProperties:false,required:['format'],properties:{format:responseTextFormat}},top_p:probability};
const messages={top_p:probability,top_k:positiveInteger,stop_sequences:{type:'array',items:{type:'string'}}};
// Reply TTS session options are required on their routes.
const tts={sample_rate:{type:'integer',minimum:1}};
const breezeTts={sample_rate:{const:24000},transport:{enum:['hosted','vllm_omni']}};
const ajv=new Ajv({allErrors:false,strict:false});
const validators=new Map<ModelProtocol|undefined,ValidateFunction>();
for(const [protocol,properties,required] of [[undefined,{},[]],['chat_completions',chat,[]],['codex_responses',responses,[]],
  ['anthropic_messages',messages,[]],['local_onnx',{},[]],['dashscope_embedding',{},[]],['vidu_component',{},[]],['openai_live',{},[]],
  ['dashscope_realtime',{},[]],['dashscope_tts',tts,['sample_rate']],
  ['breeze_tts',breezeTts,['sample_rate','transport']]] as const){
  validators.set(protocol,ajv.compile({type:'object',additionalProperties:false,properties,required,definitions:{outputSchema}}));
}
/** One positive request-parameter contract. Standard budgets/thinking remain their existing typed authority fields. */
export function validateProviderParameters(value:Record<string,unknown>|undefined,protocol:ModelProtocol|undefined,path='/parameters/extra_body'):void {
  if(!validators.get(protocol)!(value??{}))throw Object.assign(new ContractError('MODEL_SETTINGS_EXTRA_BODY_INVALID'),{settings_path:path});
}
/** Voices per protocol; configured model options impose any narrower list. */
export const providerVoiceName=/^[A-Za-z0-9_.-]{1,64}$/u;
export function validateProviderVoice(voice:string|undefined,protocol:ModelProtocol|undefined,path='/parameters/voice'):void {
  const valid=voice===undefined||(protocol==='openai_live'?voice.length>0:
    (protocol==='dashscope_realtime'||protocol==='dashscope_tts'||protocol==='breeze_tts')&&providerVoiceName.test(voice));
  if(!valid)throw Object.assign(new ContractError('MODEL_SETTINGS_VOICE_INVALID'),{settings_path:path});
}
