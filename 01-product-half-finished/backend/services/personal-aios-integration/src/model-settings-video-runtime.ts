import {check} from './contracts.ts';
import type {ModelSettingsAuthority} from './model-settings.ts';
import type {VideoCallAssets} from '../../../phase0/gateway/src/vidu-call-session.ts';

/** A call pins one immutable route and credential. Appearance remains owned by the avatar profile. */
export function resolveModelSettingsVideo(authority:ModelSettingsAuthority,assets:VideoCallAssets,revision=authority.read().groups.brain.effective){
  const profile='owner',route=authority.resolve(authority.environment_id,profile,'video.generate',revision);
  check(!route.disabled&&route.provider?.wire_protocol==='vidu_component'&&!route.ordered_fallbacks.length,
    'MODEL_SETTINGS_VIDEO_ROUTE_UNSUPPORTED',409);
  check(new URL(route.provider.base_url).origin===route.provider.base_url,'MODEL_SETTINGS_VIDEO_ORIGIN_REQUIRED',409);
  check(route.credential_handle,'MODEL_SETTINGS_VIDEO_KEY_REQUIRED',409);
  const apiKey=authority.credential({environment_id:authority.environment_id,profile,revision,handle:route.credential_handle});
  const configuration={...assets,provider:'vidu_component' as const,base_url:route.provider.base_url,component_model:route.model_id!};
  return {configuration,apiKey,modelRevision:revision};
}
