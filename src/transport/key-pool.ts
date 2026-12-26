import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {existsSync} from 'node:fs';
import path from 'node:path';
import {openGatewayDatabase} from './window-db.js';
import {dataRoot,onLocationChange,requireCurrentLocation} from '../config/paths.js';
import {knownCategory,type Category} from './categories.js';

export type KeyPoolStrategy='priority'|'round_robin';
export type KeySlotPhase='healthy'|'cooldown'|'exhausted'|'auth_failed';
export type KeyFaultKind='rate'|'quota'|'auth';

export interface KeySlotConfig {
 id:string;
 stamp?:string;
}

export interface KeySlotRecord {
 phase:KeySlotPhase;
 streak:number;
 level:number;
 until:number;
 lease?:string;
 expiry?:number;
 category?:Category;
 stamp?:string;
 ok_count:number;
 err_count:number;
 last_used:number;
}

export interface KeySlotSummary {
 slot_id:string;
 phase:KeySlotPhase|'probing';
 until:number|null;
 level:number;
 streak:number;
 category:Category|null;
 ok_count:number;
 err_count:number;
 last_used:number;
}

const rateSteps=[0,15000,30000,60000,120000,300000];
const isolationMs=30*60*1000;
const probeLeaseMs=60000;

const emptyRecord=():KeySlotRecord=>({
 phase:'healthy',streak:0,level:0,until:0,ok_count:0,err_count:0,last_used:0
});

export function keyPoolFault(category:Category|string|undefined):KeyFaultKind|null{
 if(category==='auth')return 'auth';
 if(category==='quota'||category==='group')return 'quota';
 if(category==='rate'||category==='concurrency')return 'rate';
 return null;
}

function summarize(slotId:string,raw:unknown,now:number):KeySlotSummary|null{
 if(typeof raw!=='string')return null;
 const r:KeySlotRecord=JSON.parse(raw);
 if(![r.streak,r.level,r.until,r.ok_count,r.err_count,r.last_used].every(v=>Number.isSafeInteger(v)&&v>=0)||r.level>=rateSteps.length)
  throw Error('密钥槽位状态不可用');
 const activeUntil=r.until>now?r.until:null;
 const probing=!activeUntil&&Boolean(r.lease&&(r.expiry??0)>now);
 const phase:KeySlotSummary['phase']=probing?'probing':activeUntil?r.phase:'healthy';
 return {
  slot_id:slotId,
  phase,
  until:activeUntil,
  level:r.level,
  streak:r.streak,
  category:knownCategory(r.category)??null,
  ok_count:r.ok_count,
  err_count:r.err_count,
  last_used:r.last_used
 };
}

export interface KeyPoolStore {
 transaction<T>(provider:string,slotIds:readonly string[],fn:(records:Map<string,KeySlotRecord>)=>T):T;
}

export class MemoryKeyPool implements KeyPoolStore {
 private readonly rows=new Map<string,Map<string,KeySlotRecord>>();
 transaction<T>(provider:string,slotIds:readonly string[],fn:(records:Map<string,KeySlotRecord>)=>T):T{
  let table=this.rows.get(provider);
  if(!table){table=new Map();this.rows.set(provider,table)}
  const view=new Map<string,KeySlotRecord>();
  for(const id of slotIds){
   let rec=table.get(id);
   if(!rec){rec=emptyRecord();table.set(id,rec)}
   view.set(id,rec);
  }
  return fn(view);
 }
 inspect(provider:string,now:number):KeySlotSummary[]{
  const table=this.rows.get(provider);
  if(!table)return [];
  const out:KeySlotSummary[]=[];
  for(const [id,rec] of table){
   const s=summarize(id,JSON.stringify(rec),now);
   if(s)out.push(s);
  }
  return out;
 }
}

// Shared across processes via gateway-v2.sqlite. Strictly stores slot IDs and
// sanitized timing/counters — never plaintext keys, vault names, URLs or job IDs.
export class SqliteKeyPool implements KeyPoolStore {
 private db?:DatabaseSync;
 constructor(private fixedFolder?:string){}
 private get folder(){
  if(this.fixedFolder)return this.fixedFolder;
  requireCurrentLocation();
  return dataRoot;
 }
 inspect(provider:string,now:number):KeySlotSummary[]{
  const file=path.join(this.folder,'gateway-v2.sqlite');
  if(!this.db&&!existsSync(file))return [];
  const db=this.db??new DatabaseSync(file,{readOnly:true,timeout:100});
  try{
   if(!this.db){
    db.exec('PRAGMA trusted_schema=OFF');
    if(!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='key_slot'").get())return [];
   }
   const rows=db.prepare('SELECT slot_id,data FROM key_slot WHERE provider=? ORDER BY slot_id').all(provider);
   const out:KeySlotSummary[]=[];
   for(const row of rows){
    const s=summarize(String(row.slot_id),row.data,now);
    if(s)out.push(s);
   }
   return out;
  }finally{if(!this.db)db.close()}
 }
 transaction<T>(provider:string,slotIds:readonly string[],fn:(records:Map<string,KeySlotRecord>)=>T):T{
  const db=this.db??=openGatewayDatabase(this.folder,
   'CREATE TABLE IF NOT EXISTS key_slot (provider TEXT NOT NULL, slot_id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(provider, slot_id))');
  db.exec('BEGIN IMMEDIATE');
  try{
   const prior=new Map<string,string>();
   const view=new Map<string,KeySlotRecord>();
   const select=db.prepare('SELECT data FROM key_slot WHERE provider=? AND slot_id=?');
   for(const id of slotIds){
    const raw=select.get(provider,id)?.data;
    if(typeof raw==='string'){prior.set(id,raw);view.set(id,JSON.parse(raw))}
    else view.set(id,emptyRecord());
   }
   const result=fn(view);
   const upsert=db.prepare('INSERT OR REPLACE INTO key_slot(provider,slot_id,data) VALUES(?,?,?)');
   for(const [id,rec] of view){
    const encoded=JSON.stringify(rec);
    if(encoded!==prior.get(id))upsert.run(provider,id,encoded);
   }
   db.exec('COMMIT');
   return result;
  }catch(e){db.exec('ROLLBACK');throw e}
 }
 close(){this.db?.close();this.db=undefined}
}

export const sharedKeyPool=new SqliteKeyPool();
onLocationChange(()=>sharedKeyPool.close());

function maybeUnban(rec:KeySlotRecord,slot:KeySlotConfig){
 if((rec.phase==='auth_failed'||rec.phase==='exhausted')&&slot.stamp&&rec.stamp&&rec.stamp!==slot.stamp){
  rec.phase='healthy';
  rec.streak=0;
  rec.level=0;
  rec.until=0;
  delete rec.category;
  delete rec.lease;
  delete rec.expiry;
  rec.stamp=slot.stamp;
 }
}

export type AcquireResult=
 |{ok:true,slotId:string,probing:boolean}
 |{ok:false,reason:'cooldown'|'probe'|'exhausted',until:number|null,category?:Category};

export class KeyPoolRequest {
 private readonly ticket=randomUUID();
 private readonly slotIds:string[];
 private readonly stampBySlot:Map<string,string|undefined>;
 private activeSlot?:string;
 private probing=false;

 constructor(
  private readonly store:KeyPoolStore,
  private readonly provider:string,
  private readonly slots:readonly KeySlotConfig[],
  private readonly strategy:KeyPoolStrategy='priority'
 ){
  this.slotIds=slots.map(s=>s.id);
  this.stampBySlot=new Map(slots.map(s=>[s.id,s.stamp]));
 }

 hasAlternative(now:number,exclude:ReadonlySet<string>):boolean{
  return this.store.transaction(this.provider,this.slotIds,records=>{
   for(const slot of this.slots){
    if(exclude.has(slot.id))continue;
    const rec=records.get(slot.id)!;
    maybeUnban(rec,slot);
    if(rec.until>now)continue;
    if(rec.phase==='healthy')return true;
    if(!(rec.lease&&(rec.expiry??0)>now))return true;
   }
   return false;
  });
 }

 acquire(now:number,exclude?:ReadonlySet<string>):AcquireResult{
  return this.store.transaction(this.provider,this.slotIds,records=>{
   const healthy:Array<{slot:KeySlotConfig,rec:KeySlotRecord,index:number}>=[];
   const recoverable:Array<{slot:KeySlotConfig,rec:KeySlotRecord,index:number}>=[];
   let minCooldownUntil=Infinity;
   let cooldownCategory:Category|undefined;
   let hasActiveProbe=false;
   let probeCategory:Category|undefined;
   let minExhaustedUntil=Infinity;
   let exhaustedCategory:Category|undefined;

   for(let i=0;i<this.slots.length;i++){
    const slot=this.slots[i];
    const rec=records.get(slot.id)!;
    maybeUnban(rec,slot);
    if(exclude?.has(slot.id))continue;
    if(rec.until<=now){
     if(rec.phase==='healthy'){
      healthy.push({slot,rec,index:i});
     }else if(rec.lease&&(rec.expiry??0)>now&&rec.lease!==this.ticket){
      hasActiveProbe=true;
      probeCategory??=knownCategory(rec.category);
     }else{
      recoverable.push({slot,rec,index:i});
     }
    }else if(rec.phase==='cooldown'){
     if(rec.until<minCooldownUntil){
      minCooldownUntil=rec.until;
      cooldownCategory=knownCategory(rec.category);
     }
    }else{
     if(rec.until<minExhaustedUntil){
      minExhaustedUntil=rec.until;
      exhaustedCategory=knownCategory(rec.category);
     }
    }
   }

   if(healthy.length){
    const chosen=this.strategy==='round_robin'
     ?healthy.reduce((best,cur)=>cur.rec.last_used<best.rec.last_used?cur:best)
     :healthy[0];
    chosen.rec.last_used=now;
    this.activeSlot=chosen.slot.id;
    this.probing=false;
    return {ok:true,slotId:chosen.slot.id,probing:false};
   }

   if(recoverable.length){
    const chosen=this.strategy==='round_robin'
     ?recoverable.reduce((best,cur)=>cur.rec.last_used<best.rec.last_used?cur:best)
     :recoverable[0];
    chosen.rec.lease=this.ticket;
    chosen.rec.expiry=now+probeLeaseMs;
    chosen.rec.last_used=now;
    this.activeSlot=chosen.slot.id;
    this.probing=true;
    return {ok:true,slotId:chosen.slot.id,probing:true};
   }

   if(hasActiveProbe){
    return {ok:false,reason:'probe',until:now+500,category:probeCategory};
   }
   if(Number.isFinite(minCooldownUntil)){
    return {ok:false,reason:'cooldown',until:minCooldownUntil,category:cooldownCategory};
   }
   return {ok:false,reason:'exhausted',until:Number.isFinite(minExhaustedUntil)?minExhaustedUntil:null,category:exhaustedCategory};
  });
 }

 renew(now:number){
  if(!this.activeSlot||!this.probing)return;
  const id=this.activeSlot;
  this.store.transaction(this.provider,[id],records=>{
   const rec=records.get(id)!;
   if(rec.lease===this.ticket)rec.expiry=now+probeLeaseMs;
  });
 }

 finish(now:number,outcome:'success'|KeyFaultKind|'aborted',opts:{retryMs?:number,category?:Category,jitterRatio?:number}={}):number{
  const id=this.activeSlot;
  if(!id)return 0;
  const wasProbing=this.probing;
  this.activeSlot=undefined;
  this.probing=false;
  const stamp=this.stampBySlot.get(id);
  return this.store.transaction(this.provider,[id],records=>{
   const rec=records.get(id)!;
   if(wasProbing&&rec.lease===this.ticket){delete rec.lease;delete rec.expiry}
   if(outcome==='aborted')return rec.until;
   if(outcome==='success'){
    rec.phase='healthy';
    rec.streak=0;
    rec.level=0;
    rec.until=0;
    rec.ok_count++;
    rec.last_used=now;
    delete rec.category;
    if(stamp)rec.stamp=stamp;
    return 0;
   }
   rec.err_count++;
   rec.streak++;
   rec.last_used=now;
   if(stamp)rec.stamp=stamp;
   if(outcome==='auth'){
    rec.phase='auth_failed';
    rec.category='auth';
    rec.until=Math.max(rec.until,now+isolationMs);
    return rec.until;
   }
   if(outcome==='quota'){
    rec.phase='exhausted';
    rec.category=knownCategory(opts.category)??'quota';
    rec.until=Math.max(rec.until,now+Math.max(opts.retryMs??0,isolationMs));
    return rec.until;
   }
   // Rate / concurrency cooldown at slot level only
   rec.phase='cooldown';
   rec.level=Math.min(rateSteps.length-1,rec.level+1);
   rec.category=knownCategory(opts.category)??'rate';
   const serverMs=opts.retryMs&&opts.retryMs>0?Math.max(5000,opts.retryMs):0;
   const ladderMs=Math.round(rateSteps[rec.level]*(1+0.25*(opts.jitterRatio??0)));
   const waitMs=Math.max(serverMs,ladderMs);
   rec.until=Math.max(rec.until,now+waitMs);
   return rec.until;
  });
 }

 nextCooldownUntil(now:number):number{
  return this.store.transaction(this.provider,this.slotIds,records=>{
   let earliest=Infinity;
   for(const slot of this.slots){
    const rec=records.get(slot.id)!;
    if(rec.until<=now)return now;
    if(rec.phase==='cooldown'&&rec.until<earliest)earliest=rec.until;
   }
   return Number.isFinite(earliest)?earliest:now+5000;
  });
 }

 release(){
  const id=this.activeSlot;
  if(!id)return;
  this.activeSlot=undefined;
  this.probing=false;
  this.store.transaction(this.provider,[id],records=>{
   const rec=records.get(id)!;
   if(rec.lease===this.ticket){delete rec.lease;delete rec.expiry}
  });
 }
}
