import { canonical, check, ContractError, id, inactiveSource, sha256, type TrustedContext } from './contracts.ts';

export const TERMINAL_CAPABILITIES = ['display','speaker','microphone','continuous_audio','camera','notifications','health','contacts','location','owner_unlock','chat_ui','wear_state','local_wake','desktop_tools'] as const;
export type TerminalCapability = typeof TERMINAL_CAPABILITIES[number];
// A phone camera supports calls and owner-requested capture; first-person capture requires wear_state.
export const PHONE_CAPABILITIES: readonly TerminalCapability[] = Object.freeze(TERMINAL_CAPABILITIES.filter(value=>value!=='wear_state'&&value!=='local_wake'&&value!=='desktop_tools'));
export const GLASSES_CAPABILITIES: readonly TerminalCapability[] = Object.freeze(['display','speaker','microphone','continuous_audio','camera','notifications','wear_state']);
export const MAC_CAPABILITIES: readonly TerminalCapability[] = Object.freeze(['display','speaker','microphone','camera','notifications','chat_ui','desktop_tools']);
export const WATCH_CAPABILITIES: readonly TerminalCapability[] = Object.freeze(['display','speaker','microphone','notifications','health','location']);
/** Declarations are authoritative; legacy phone and the bound Watch relay retain their established defaults. */
export function terminalCapabilities(device: {device_type: string; capabilities?: readonly TerminalCapability[]|undefined}): readonly TerminalCapability[] {
  const declared = device.capabilities === undefined ? (device.device_type === 'phone' ? PHONE_CAPABILITIES : device.device_type === 'watch' ? WATCH_CAPABILITIES : []) : device.capabilities;
  check(Array.isArray(declared) && declared.every(value => TERMINAL_CAPABILITIES.includes(value)) &&
    new Set(declared).size === declared.length, device.device_type === 'mac' ? 'TERMINAL_CAPABILITY_DENIED' : 'INVALID_TERMINAL_CAPABILITIES');
  check(device.device_type === 'phone' || device.device_type === 'mac' || !declared.includes('owner_unlock'), 'TERMINAL_CAPABILITY_DENIED');
  check(!declared.includes('desktop_tools') || device.device_type === 'mac', 'TERMINAL_CAPABILITY_DENIED');
  check(device.device_type !== 'mac' || declared.every(value => value==='owner_unlock'||MAC_CAPABILITIES.includes(value)), 'TERMINAL_CAPABILITY_DENIED');
  check(device.device_type !== 'glasses' || !declared.some(value => value === 'health' || value === 'contacts'), 'TERMINAL_CAPABILITY_DENIED');
  check(!declared.includes('continuous_audio') || declared.includes('microphone'), 'TERMINAL_CAPABILITY_DENIED');
  return Object.freeze([...declared]);
}
export function hasTerminalCapability(device: {device_type: string; capabilities?: readonly TerminalCapability[]|undefined}, capability: TerminalCapability): boolean {
  return terminalCapabilities(device).includes(capability);
}
/** Owner decisions use the paired phone's unlock surface or the paired Mac's local confirmation UI. */
export function hasOwnerConfirmationSurface(device: {device_type: string; capabilities?: readonly TerminalCapability[]|undefined}): boolean {
  return hasTerminalCapability(device,'owner_unlock') || device.device_type==='mac' && hasTerminalCapability(device,'chat_ui');
}
/** First-person capture (visual memory policy, frames, capture targets) needs a worn camera, never a phone's call camera. */
export function hasFirstPersonCamera(device: {device_type: string; capabilities?: readonly TerminalCapability[]|undefined}): boolean {
  const capabilities = terminalCapabilities(device);
  return capabilities.includes('camera') && capabilities.includes('wear_state');
}

// Product identity has no HTTP credential requirement. Only the explicit fixture owns token hashes.
export interface RegisteredDevice extends Omit<TrustedContext, 'submission'> {
  /** X25519 identity from the paired-device authority, never from a control body. */
  recipient_public_key?:string;
  capabilities?: readonly TerminalCapability[]; route_version: string; output_modes: string[]; output_target?: {device_id:string;device_type:'phone'};
}
export interface FixtureRegisteredDevice extends RegisteredDevice {token_sha256: string}
export interface SourceDeviceAuthority {
  scheduled?(principal:string,device:string):Promise<RegisteredDevice>;
  withVoiceAction?<T>(source:RegisteredDevice,modality:'audio'|'data',consume:()=>Promise<T>):Promise<T>;
  verifyRunController?(source:RegisteredDevice,d:import('./contracts.ts').ProcessedEvent,sourceRouteVersion:string):Promise<void>;
  verifyOutputRecipient?(source:RegisteredDevice,d:import('./contracts.ts').ProcessedEvent,routeVersion:string):Promise<void>;
  authenticate(credential: unknown): Promise<RegisteredDevice>;
  revalidate(source: RegisteredDevice): Promise<RegisteredDevice>;
}
export function sourceSnapshot(device: RegisteredDevice): RegisteredDevice {
  id(device.device_id); id(device.principal_id); id(device.route_version); id(device.consent_ref);
  check(['mac','phone','watch','glasses'].includes(device.device_type) && typeof device.channel === 'string' && device.channel.length > 0,
    'INVALID_SOURCE_DEVICE');
  check(Array.isArray(device.output_modes) && device.output_modes.length <= 3 &&
    device.output_modes.every(mode => ['text','voice','text_and_voice'].includes(mode)) && new Set(device.output_modes).size === device.output_modes.length, 'INVALID_SOURCE_ROUTE');
  check(!device.output_target || device.device_type==='watch' && device.relay_device_id===device.output_target.device_id &&
    device.output_target.device_type==='phone' && device.output_target.device_id!==device.device_id,'INVALID_SOURCE_OUTPUT_TARGET');
  return Object.freeze({...device,capabilities:terminalCapabilities(device),...(device.output_target?{output_target:Object.freeze({...device.output_target})}:{}), output_modes: Object.freeze([...device.output_modes])}) as unknown as RegisteredDevice;
}
export class StaticFixtureDeviceAuthority implements SourceDeviceAuthority {
  private readonly devices: {hash: string; source: RegisteredDevice}[];
  private readonly issued = new WeakMap<RegisteredDevice, RegisteredDevice>();
  constructor(devices: FixtureRegisteredDevice[]) {
    this.devices = devices.map(({token_sha256, ...device}) => {
      check(/^[a-f0-9]{64}$/u.test(token_sha256), 'INVALID_DEVICE_CREDENTIAL');
      return {hash: token_sha256, source: sourceSnapshot(device)};
    });
    check(new Set(this.devices.map(device => device.hash)).size === this.devices.length, 'DUPLICATE_DEVICE_CREDENTIAL');
  }
  async authenticate(credential: unknown): Promise<RegisteredDevice> {
    check(typeof credential === 'string', 'DEVICE_AUTHENTICATION_REQUIRED', 401);
    const registered = this.devices.find(device => device.hash === sha256(credential));
    check(registered, 'DEVICE_AUTHENTICATION_REQUIRED', 401);
    const source = sourceSnapshot(registered.source); this.issued.set(source, registered.source); return source;
  }
  async revalidate(source: RegisteredDevice): Promise<RegisteredDevice> {
    const registered = this.issued.get(source);
    check(registered && canonical(source) === canonical(registered), 'DEVICE_REGISTRY_BINDING_REQUIRED', 403);
    return source;
  }
}

export interface DeviceHandleDirectoryOptions {
  authority: SourceDeviceAuthority; revalidate: (device: RegisteredDevice) => Promise<RegisteredDevice>;
  inventory?: (principal: string) => Promise<RegisteredDevice[]>;
  connected?: (principal: string) => Promise<readonly RegisteredDevice[]>;
}
export interface ResolveDeviceOptions {
  fallback?: boolean; revalidate?: (device: RegisteredDevice) => Promise<RegisteredDevice>; errorCode?: string;
}
const isRevoked = (e: unknown) => typeof e === 'object' && e !== null && 'code' in e && e.code === 'PAIRED_DEVICE_REVOKED';
const scheduledUnavailable = (e: unknown) => inactiveSource(e) || e instanceof ContractError && ['SCHEDULE_OWNER_REQUIRED', 'SCHEDULE_SOURCE_REQUIRED', 'SCHEDULE_DEVICE_REQUIRED'].includes(e.code);
const chatUiOrder = (a: RegisteredDevice, b: RegisteredDevice) => Number(b.device_type === 'phone') - Number(a.device_type === 'phone') || a.device_id.localeCompare(b.device_id);

/** Domain-agnostic live/scheduled handle directory for paired devices. */
export class DeviceHandleDirectory {
  private readonly handles = new Map<string, RegisteredDevice>();
  private readonly options: DeviceHandleDirectoryOptions;
  constructor(options: DeviceHandleDirectoryOptions) { this.options = options; }
  private key(principal: string, deviceId: string): string { return JSON.stringify([principal, deviceId]); }
  remember(device: RegisteredDevice): RegisteredDevice { this.handles.set(this.key(device.principal_id, device.device_id), device); return device; }
  forget(device: RegisteredDevice): void { const k = this.key(device.principal_id, device.device_id); if (this.handles.get(k) === device) this.handles.delete(k); }
  cached(principal?: string): RegisteredDevice[] {
    return [...this.handles.values()].filter(d => principal === undefined || d.principal_id === principal);
  }
  async inventoryOrCached(principal: string): Promise<RegisteredDevice[]> {
    return this.options.inventory ? this.options.inventory(principal) : this.cached(principal);
  }
  async resolve(principal: string, deviceId: string, options: ResolveDeviceOptions = {}): Promise<RegisteredDevice> {
    const revalidate = options.revalidate ?? this.options.revalidate, fallback = options.fallback === true;
    const errorCode = options.errorCode ?? 'DEVICE_SOURCE_NOT_CONNECTED';
    let revoked = false;
    const verify = async (device: RegisteredDevice, trackRevoked: boolean): Promise<RegisteredDevice | undefined> => {
      try { return this.remember(await revalidate(device)); }
      catch (error) {
        if (trackRevoked && isRevoked(error)) { this.forget(device); revoked = true; if (!fallback) throw error; return undefined; }
        if (inactiveSource(error)) { this.forget(device); return undefined; }
        throw error;
      }
    };
    const scheduled = async (id: string, trackRevoked: boolean): Promise<RegisteredDevice | undefined> => {
      if (!this.options.authority.scheduled) return undefined;
      try {
        const s = await this.options.authority.scheduled(principal, id);
        return s.principal_id === principal && s.device_id === id ? verify(s, trackRevoked) : undefined;
      } catch (error) {
        if (trackRevoked && isRevoked(error)) { revoked = true; if (!fallback) throw error; return undefined; }
        if (scheduledUnavailable(error)) return undefined;
        throw error;
      }
    };
    const held = this.handles.get(this.key(principal, deviceId));
    if (held) { const active = await verify(held, true); if (active) return active; }
    const connected = this.options.connected ? await this.options.connected(principal) : [];
    const live = !revoked ? connected.find(d => d.principal_id === principal && d.device_id === deviceId) : undefined;
    if (live) { const active = await verify(live, true); if (active) return active; }
    const inventory = this.options.inventory ? await this.options.inventory(principal) : undefined;
    if (!revoked) {
      if (inventory && !inventory.some(d => d.principal_id === principal && d.device_id === deviceId)) revoked = true;
      else { const active = await scheduled(deviceId, true); if (active) return active; }
    }
    if (fallback) {
      const pick = (list: readonly RegisteredDevice[]) => list.filter(d => d.principal_id === principal && d.device_id !== deviceId && hasTerminalCapability(d, 'chat_ui')).sort(chatUiOrder);
      for (const candidate of pick(connected)) { const active = await verify(candidate, false); if (active) return active; }
      for (const candidate of pick(inventory ?? this.cached(principal))) {
        const cached = this.handles.get(this.key(principal, candidate.device_id));
        const active = (cached && await verify(cached, false)) ?? await scheduled(candidate.device_id, false);
        if (active) return active;
      }
    }
    throw revoked ? new ContractError('PAIRED_DEVICE_REVOKED', 403) : new ContractError(errorCode, 409);
  }
}
