import {check,digest,sha256,type RawEvent,type TrustedContext} from './contracts.ts';
import type {UnknownClockRaw} from './unknown-clock.ts';
import type {TrackChunk} from './memory/stream-entry.ts';

/** The admission producer and the pending-input index use the same capture identity. */
export type Capture=({kind:'stream'|'unknown';raw:Omit<RawEvent,'payload'>|Omit<UnknownClockRaw,'payload'>;chunk:TrackChunk}|
  {kind:'original';raw:Omit<RawEvent,'payload'>})&{trusted:TrustedContext;received_at:string;binding?:unknown};
export function captureRef(c:Capture):string{
  if(c.kind==='original')return `l5:${digest({principal_id:c.trusted.principal_id,event_id:c.raw.event_id})}`;
  return c.kind==='unknown'?`l5-quarantine:${digest([c.trusted.principal_id,c.raw.event_id,c.chunk.track_id,c.chunk.stream_epoch,c.chunk.seq])}`:
    `l5:${digest({event_id:c.raw.event_id,principal_id:c.trusted.principal_id,device_id:c.raw.device_id})}`;
}
export function pendingIngress(key:string,bytes:Uint8Array):{ref:string;object:string}{
  const input=JSON.parse(Buffer.from(bytes).toString()) as {schema:string;record:Capture;object_hash:string};
  check(input.schema==='paios.raw-ingress.v1'&&sha256(bytes)===key&&/^[a-f0-9]{64}$/u.test(input.object_hash),'RAW_INGRESS_METADATA_INVALID',500);
  return {ref:captureRef(input.record),object:input.object_hash};
}
