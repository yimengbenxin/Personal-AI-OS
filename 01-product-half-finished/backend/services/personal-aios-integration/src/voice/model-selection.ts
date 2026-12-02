import type {ModelSettingsAuthority} from '../model-settings-authority-entry.ts';
import {selectedCallRole} from '../model-settings-contract-entry.ts';
import type {createGptLiveSession} from './gpt-live-session.mjs';

/** Resolve one effective revision per front creation; desired edits never supply runtime credentials. */
export function resolveCallModel(authority:ModelSettingsAuthority):Parameters<typeof createGptLiveSession>[0]|undefined {
  const revision=authority.read().groups.brain.effective;
  if(revision===0)return undefined;
  const snapshot=authority.readRevision(revision).snapshot;
  const role=selectedCallRole(snapshot);
  if(role?.id!=='call.voice')return undefined;
  const resolved=authority.resolve(authority.environment_id,'owner','call.voice',revision);
  const provider=resolved.provider!;
  const apiKey=authority.credential({environment_id:authority.environment_id,profile:'owner',revision,handle:resolved.credential_handle!});
  return {destination:provider,model:resolved.model_id as 'gpt-live-1',voice:resolved.parameters.voice!,
    baseURL:provider.base_url,apiKey,
    ...(provider.egress_proxy?{egress_proxy:provider.egress_proxy}:{})};
}
