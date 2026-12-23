import {ACTIVITY_REPLAY_MS,type ActivitySaved,type ActivityUpdate} from './activity.ts';
import {ActivityHistory,type ActivityView} from './activity-history.ts';
import type {Admission,RunAdmission} from './admission.ts';
import {check} from './contracts.ts';
import {coalescedPublication} from './publication.ts';

type Deliver=(packet:ActivityUpdate)=>Promise<void>;
type Ready=(signal:AbortSignal)=>Promise<void>;
type Publisher=ReturnType<typeof coalescedPublication>;

/** Device subscriptions read the history's durable projections; they own no activity facts. */
export class ActivityDelivery {
  private readonly watchers=new Set<{principal:string;pending:Map<string,ActivityUpdate>;publisher:Publisher}>();
  private readonly ledgerWatchers=new Set<{principal:string;publisher:Publisher}>();
  private readonly inflight=new Set<Promise<void>>();
  private readonly history:ActivityHistory;
  private readonly load:()=>Promise<void>;
  private readonly admission:Pick<RunAdmission,'readOnly'|'readTerminal'>;
  private readonly settle:(view:ActivityView,record:Admission,updatedAt?:number)=>Promise<void>;
  constructor(history:ActivityHistory,load:()=>Promise<void>,admission:Pick<RunAdmission,'readOnly'|'readTerminal'>,
    settle:(view:ActivityView,record:Admission,updatedAt?:number)=>Promise<void>) {
    this.history=history;this.load=load;this.admission=admission;this.settle=settle;
  }

  private shown(saved:ActivitySaved):boolean {const card=saved.packet.card;
    return !card.completed_at||Date.now()-Math.max(Date.parse(card.completed_at),saved.replay_at_ms??0)<ACTIVITY_REPLAY_MS;}

  publish(view:ActivityView,previous:ActivitySaved|undefined):void {
    for(const watcher of this.ledgerWatchers)if(watcher.principal===view.principal)watcher.publisher.push();
    const snapshot=view.snapshot();if(!snapshot)return;
    if(this.shown(snapshot)||previous&&this.shown(previous))for(const watcher of this.watchers)
      if(watcher.principal===view.principal){watcher.pending.set(snapshot.packet.card.id,snapshot.packet);watcher.publisher.push();}
  }

  async replay(principal:string,deliver:Deliver):Promise<void> {
    await this.load();
    // Restore terminal receipts after loading; refresh may publish errands through the same loader.
    try {
      for(const view of this.history.views.values()){
        if(view.principal!==principal||!(view.card?.state==='running'||view.hasUnresolvedSubagents))continue;
        const record=await this.admission.readOnly(view.principal,view.session,view.processed);
        if(record&&record.state!==view.snapshot()?.final&&['completed','failed','cancelled','expired'].includes(record.state)){
          const native=await this.admission.readTerminal(view.principal,view.session,view.processed);
          await this.settle(view,record,native?.updated_at);
        }
      }
    }finally {
      await this.history.writes;
      const saved=[...this.history.views.values()].filter(view=>view.principal===principal)
        .flatMap(view=>{const snapshot=view.snapshot();return snapshot?[snapshot]:[];})
        .sort((a,b)=>a.packet.card.revision-b.packet.card.revision);
      for(const snapshot of saved)if(this.shown(snapshot))await deliver(snapshot.packet);
    }
  }

  private track(work:()=>Promise<void>):Promise<void> {
    const pending=work();this.inflight.add(pending);
    const clear=()=>{this.inflight.delete(pending);};
    pending.then(clear,clear);
    return pending;
  }

  async watch(principal:string,deliver:Deliver,onError:(error:unknown)=>void,ready?:Ready):Promise<()=>void> {
    const pending=new Map<string,ActivityUpdate>();let initial=true;
    const publisher=coalescedPublication(signal=>this.track(async()=>{
      try {
        if(initial){await this.replay(principal,async packet=>{
          if((pending.get(packet.card.id)?.card.revision??0)<packet.card.revision)pending.set(packet.card.id,packet);
        });initial=false;}
      }finally {
        for(const [key,packet] of [...pending].sort((a,b)=>a[1].card.revision-b[1].card.revision)){
          signal.throwIfAborted();await deliver(packet);if(pending.get(key)===packet)pending.delete(key);
        }
      }
    }),onError,undefined,ready);
    const watcher={principal,pending,publisher};this.watchers.add(watcher);publisher.push();
    return ()=>{publisher.stop();this.watchers.delete(watcher);};
  }

  async watchLedger(principal:string,deliver:Deliver,onError:(error:unknown)=>void,ready?:Ready,afterSeq=0):Promise<()=>void> {
    check(Number.isSafeInteger(afterSeq)&&afterSeq>=0,'ACTIVITY_JOURNAL_CURSOR_INVALID');let cursor=afterSeq;
    const publisher=coalescedPublication(signal=>this.track(async()=>{
      await this.load();
      for(;;){const page=await this.history.page(principal,cursor);
        for(const update of page.updates){signal.throwIfAborted();await deliver(update.packet);cursor=update.seq;}
        cursor=Math.max(cursor,page.cursor);if(!page.more)break;
      }
    }),onError,undefined,ready);
    const watcher={principal,publisher};this.ledgerWatchers.add(watcher);publisher.push();
    return ()=>{publisher.stop();this.ledgerWatchers.delete(watcher);};
  }

  async stop():Promise<void> {
    for(const watcher of this.watchers)watcher.publisher.stop();this.watchers.clear();
    for(const watcher of this.ledgerWatchers)watcher.publisher.stop();this.ledgerWatchers.clear();
    while(this.inflight.size)await Promise.allSettled([...this.inflight]);
  }
}
