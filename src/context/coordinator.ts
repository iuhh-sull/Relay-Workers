import {automaticHandoff} from './continuity.js';
import {recordUsage} from '../providers/client.js';
import {randomUUID} from 'node:crypto';
import type {AppServer,CompactOptions,CompactReceipt} from '../runtime/app-server.js';
import {checkpointJob,read,persist,messages,type RecordJob} from '../state.js';
import {canRollover,handoffText} from './index.js';

type Options=Omit<CompactOptions,'generation'>&{server:Pick<AppServer,'compact'>,engine?:'magpie'|'app-server'|'cli'|'sdk'};
type Result='blocked'|'handoff'|'compacted';

// One operation per frozen history. Publish the reservation and checkpoint before
// requesting work. An uncertain exit leaves the reservation for manual reconciliation.
export async function compactJob(r:RecordJob,o:Options):Promise<Result>{
 const c=r.context??={},generation=r.generation??0,revision=r.revision;
 const boundary=[generation,r.interactions??0].join('/');
 if(c.compact?.boundary===boundary||c.compact?.state==='running'||!o.threadId||
    o.signal.aborted||!canRollover(r)||!o.allowed())return 'blocked';
 const op=randomUUID();
 const saved=read(r.id);
 if(messages(r.id).some(m=>m.delivery_id)||saved.event!==r.event||saved.status!==r.status||saved.revision!==revision)return 'blocked';
 const handoff=handoffText(r);
 const cp=checkpointJob(r.id,r.event);
 const base={op,ownerPid:process.pid,boundary,threadId:o.threadId,engine:o.engine??'app-server',checkpoint:cp.id};
 const begin=structuredClone(r);
 begin.context={...c,prepared:handoff,compact:{...base,state:'running'}};
 begin.meter.turns++;
 begin.meter.attempts=(begin.meter.attempts??0)+1;
 persist(begin,cp.event,[{kind:'recovery',data:begin.context.compact}]);
 Object.assign(r,begin);
 const valid=()=>{
  const live=read(r.id);
  return live.context?.compact?.op===op&&live.context.compact.state==='running'&&
   live.status===r.status&&live.revision===revision&&(live.generation??0)===generation&&
   live.interactions===r.interactions&&live.provider===r.provider&&live.model===r.model&&
   !o.signal.aborted&&o.allowed();
 };
 let receipt,measured:CompactReceipt['usage'];
 const observedUsage:NonNullable<CompactOptions['observedUsage']>=usage=>{
  if(measured)return;
  measured=structuredClone(usage);
  o.observedUsage?.(structuredClone(usage));
 };
 try{
  receipt=await o.server.compact({...o,generation,allowed:valid,observedUsage});
  if(receipt.threadId!==o.threadId||receipt.generation!==generation||!receipt.itemId||!receipt.turnId)receipt=undefined;
 }catch{receipt=undefined}
 const usage=receipt?.usage??measured;
 // Unrelated queue appends are allowed. The storage write cursor still excludes
 // concurrently changed task snapshots or an older generation.
 if(!valid()){
  const live=read(r.id);
  const compact=live.context?.compact;
  if(compact?.op===op&&compact.state==='running'&&live.status!=='cancelled'){
   compact.state='uncertain';
   if(usage){recordUsage(live.meter,usage);compact.usage=usage}
   persist(live,live.event,[{kind:'recovery',data:compact}]);
   Object.assign(r,live);
  }
  return 'blocked';
 }
 const next=structuredClone(r);
 const context=next.context!;
 if(usage)recordUsage(next.meter,usage);
 if(receipt){
  context.compact={...base,state:'completed',receipt:{...receipt,usage}};
  context.historyVersion=(context.historyVersion??0)+1;
  context.window=0;context.tokens=0;context.reminder=false;
  delete context.prepared;delete context.checkedAt;
  next.meter.compactions=(next.meter.compactions??0)+1;
 }else context.compact={...base,state:'failed',usage};
 persist(next,undefined,[{kind:'recovery',data:context.compact}]);
 Object.assign(r,next);
 return receipt?'compacted':automaticHandoff(r)&&canRollover(r)?'handoff':'blocked';
}
