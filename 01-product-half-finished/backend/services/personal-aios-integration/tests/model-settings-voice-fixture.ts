import {promises as fs} from 'node:fs';
import {join} from 'node:path';
import {ModelSettingsAuthority} from '../src/model-settings.ts';
import {voiceSettingsFromActual} from '../src/model-settings-voice-migration.ts';
import type {CentralProvisionConfiguration} from '../src/main.ts';

/** Explicit offline fixture adoption through the real authority and migration producer. */
export async function fixtureVoiceSettings(root:string,config:Pick<CentralProvisionConfiguration,'voice_frontend'|'tts'>,
  voiceKey:string,ttsKey=voiceKey+'-tts'){
  const front=config.voice_frontend!;
  const modelSettings={environment_id:'voice-provision-fixture',master_key_file:join(root,'model-master'),
    service_key_file:join(root,'model-service'),projection_dir:join(root,'model-projections')};
  await fs.writeFile(modelSettings.master_key_file,Buffer.alloc(32,71),{mode:0o600});
  await fs.writeFile(modelSettings.service_key_file,'synthetic-model-service-credential',{mode:0o600});
  const actual={...front,dialect:front.dialect??'nested-audio' as const,
    transcription_model:front.transcription_model??'fixture-asr',...(front.call?{call:{...front.call,
      dialect:front.call.dialect??front.dialect??'nested-audio' as const,
      transcription_model:front.call.transcription_model??front.transcription_model??'fixture-asr'}}:{})};
  const authority=ModelSettingsAuthority.open(join(root,'storage/model-settings'),{
    environment_id:modelSettings.environment_id,master_key_file:modelSettings.master_key_file});
  try{
    authority.bootstrap(voiceSettingsFromActual({voice_frontend:actual,...(config.tts?{tts:config.tts}:{})},
      {frontend:'fixture-voice',call:'fixture-voice',...(config.tts?{tts:'fixture-tts'}:{})}),
      {'fixture-voice':voiceKey,...(config.tts?{'fixture-tts':ttsKey}:{})});
  }finally{authority.close();}
  return modelSettings;
}
