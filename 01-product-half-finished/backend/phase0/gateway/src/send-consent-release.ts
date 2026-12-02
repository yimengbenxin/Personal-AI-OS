import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {loadHostConfiguration,readHostKey} from '../../../services/personal-aios-integration/src/host-configuration.ts';
import {PosixStorage} from '../../../services/personal-aios-integration/src/memory/storage-entry.ts';
import {migrateSendConsents} from '../../../services/personal-aios-integration/src/capability/send-consent-entry.ts';
import {HermesClient} from '../../../services/personal-aios-integration/src/hermes-client-entry.ts';
import {check} from '../../../services/personal-aios-integration/src/contracts.ts';
import {parseConfiguredOwnerPolicy} from './rayneo-demo-owner-projection.ts';
import type {SendDirectory} from '../../../../../capability/contracts/send-recipient.ts';

/** Read the directory through the same native loader as send preparation. */
export async function releaseSendConsents(configPath:string){
  const config=await loadHostConfiguration(configPath) as {storage_root:string;core_profile?:{profile_home?:string;native_profile_home?:string};
    hermes_base_url:string;hermes_key_file:string;native_request_timeout_ms:number;max_read_bytes:number;product_resources:{owner_policy_file:string}};
  const principal=parseConfiguredOwnerPolicy(JSON.parse(await readFile(config.product_resources.owner_policy_file,'utf8'))).userId;
  const native=new HermesClient(config.hermes_base_url,await readHostKey(config.hermes_key_file),config.native_request_timeout_ms,config.max_read_bytes);
  const result=await native.capability('send-directory',{}) as {profile_home:string;directory:SendDirectory};
  const home=config.core_profile?.native_profile_home??config.core_profile?.profile_home??'/opt/data';
  check(typeof result.profile_home==='string'&&resolve(result.profile_home)===resolve(home),'SEND_DIRECTORY_PROFILE_MISMATCH',409);
  const directory=result.directory;
  return migrateSendConsents(new PosixStorage(config.storage_root),principal,directory);
}
