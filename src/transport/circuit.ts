import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {existsSync} from 'node:fs';
import path from 'node:path';
import {openGatewayDatabase} from './window-db.js';
import {dataRoot,onLocationChange,requireCurrentLocation} from '../config/paths.js';
import type {Attempt} from './accounting.js';
import {knownCategory,type Category} from './categories.js';

type Circuit={streak:number,level:number,until:number,epoch:number,lease?:string,expiry?:number,preferred?:string,main?:true,category?:Category};
const empty=():Circuit=>({streak:0,level:0,until:0,epoch:0});
const steps=[0,30000,60000,120000,240000,300000];
export const modelCircuit=(id:string,model:string)=>JSON.stringify([id,model]);
type Summary={phase:'cooldown'|'probing'|'recovering'|'tracking',until:number|null,
 level:number,streak:number,category:Category|null};
function summarize(data:unknown,now:number):Summary|null{
 if(typeof data!=='string')return null;
 const c:Circuit=JSON.parse(data);
 if(![c.streak,c.level,c.until].every(v=>Number.isSafeInteger(v)&&v>=0)||c.level>=steps.length)
  throw Error('冷却记录不可用');
 if(!c.streak&&!c.level&&!c.until)return null;
 const until=c.until>now?c.until:null;
 const phase=until?'cooldown':c.lease&&(c.expiry??0)>now?'probing':c.level||c.until?'recovering':'tracking';
 return {phase,until,level:c.level,streak:c.streak,category:knownCategory(c.category)??null};
}
export interface CircuitStore{
 update<T>(id:string,change:(c:Circuit)=>T):T
}
export class MemoryCircuits implements CircuitStore{
 private rows=new Map<string,Circuit>();
 update<T>(id:string,change:(c:Circuit)=>T){
  const row=this.rows.get(id)??empty();
  this.rows.set(id,row);
  return change(row)
 }
}

// Shared by separate terminal processes. No job IDs, requests or responses on disk.
export class SqliteCircuits implements CircuitStore{
 private db?:DatabaseSync;
 constructor(private fixedFolder?:string){}
 private get folder(){
  if(this.fixedFolder)return this.fixedFolder;
  requireCurrentLocation();
  return dataRoot;
 }
 // Both scopes come from one read snapshot. A diagnostic read must never
 // acquire a probe, create an empty row or expose another model's state.
 inspect(id:string,model:string,now:number){
  const file=path.join(this.folder,'gateway-v2.sqlite');
  if(!this.db&&!existsSync(file))return {site:null,model:null};
  const db=this.db??new DatabaseSync(file,{readOnly:true,timeout:100});
  try{
   if(!this.db){
    db.exec('PRAGMA trusted_schema=OFF');
    if(!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='circuit'").get())
     return {site:null,model:null};
   }
   const key=modelCircuit(id,model);
   const rows=db.prepare('SELECT provider,data FROM circuit WHERE provider IN (?,?)').all(id,key);
   const read=(name:string)=>summarize(rows.find(row=>row.provider===name)?.data,now);
   return {site:read(id),model:read(key)};
  }finally{if(!this.db)db.close()}
 }
 update<T>(id:string,change:(c:Circuit)=>T){
  const db=this.db??=openGatewayDatabase(this.folder,
   'CREATE TABLE IF NOT EXISTS circuit (provider TEXT PRIMARY KEY, data TEXT NOT NULL)');
  db.exec('BEGIN IMMEDIATE');
  try{
   const previous=db.prepare('SELECT data FROM circuit WHERE provider=?').get(id)?.data;
   const row:Circuit=typeof previous==='string'?JSON.parse(previous):empty();
   const result=change(row);
   const data=JSON.stringify(row);
   if(data!==previous)db.prepare('INSERT OR REPLACE INTO circuit VALUES(?,?)').run(id,data);
   db.exec('COMMIT');
   return result
  }catch(e){db.exec('ROLLBACK');throw e}
 }
 close(){this.db?.close();this.db=undefined}
}

export const shared=new SqliteCircuits();
onLocationChange(()=>shared.close());
export class CircuitRequest{
 private ticket=randomUUID();
 private epoch=-1;
 private enteredStreak=0;
 private probe=false;
 private readonly auxiliary:boolean;
 waiting?:{cause:'cooldown'|'probe',category?:Category};
 constructor(private store:CircuitStore,private id:string,kind?:Attempt['kind']){
  this.auxiliary=kind==='models'||kind==='title'||kind==='sdk_title'
 }
 enter(now:number){
  return this.store.update(this.id,c=>{
   this.waiting=undefined;
   const blocked=(cause:'cooldown'|'probe',until:number)=>{
    this.waiting={cause,category:knownCategory(c.category)};
    return until
   };
   if(c.until>now)return blocked('cooldown',c.until);
   // Retry-After can expire before the third failure. Give this window
   // the same single trial as a cooldown, without advancing its level.
   if(c.level||c.until){
    if(c.lease&&(c.expiry??0)>now)return blocked('probe',now+500);
    // Give the original waiting attempt priority, with a bounded grace after a crash.
    if(c.preferred&&c.preferred!==this.ticket&&c.until+1000>now)return blocked('probe',c.until+1000);
    if(!c.level)c.epoch++;
    c.lease=this.ticket;c.expiry=now+60000;delete c.preferred;
    this.probe=true
   }else this.probe=false; // A prior trial's lease may have expired while it was in flight.
   this.enteredStreak=c.streak;
   this.epoch=c.epoch;
   return 0
  })
 }
 renew(now:number){
  if(this.probe)this.store.update(this.id,c=>{if(c.lease===this.ticket)c.expiry=now+60000})
 }
 finish(now:number,outcome:'success'|'temporary'|'permanent'|'aborted',minimum=0,category?:Category,localDelay?:number){
  return this.store.update(this.id,c=>{
   if(c.epoch!==this.epoch||this.probe&&c.lease!==this.ticket){
    // Another in-flight response can extend a still active wait, but
    // cannot reopen a recovered circuit or take a newer trial's lease.
    if(!this.probe&&this.epoch>=0&&this.epoch+1===c.epoch&&c.until>now&&outcome==='temporary'&&now+minimum>c.until){
     c.until=now+minimum;c.category=knownCategory(category);
    }
    return c.until
   }
   if(this.probe){delete c.lease;delete c.expiry;this.probe=false}
   if(outcome==='aborted')return c.until;
   if(outcome==='temporary'){
    c.streak++;
    if(c.until<=now||now+minimum>c.until)c.category=knownCategory(category);
    if(!this.auxiliary)c.main=true;
    if(minimum>0&&now+minimum>c.until){
     c.until=now+minimum;c.preferred=this.ticket
    }
    if(c.level||c.streak>=3){
     c.level=Math.min(5,c.level+1);
     // A continuous request already spaces out its retries by round. Share
     // that delay and the single recovery probe with other callers. Never
     // shorten an existing cooldown or a server-provided Retry-After.
     const until=now+(localDelay??steps[c.level]);
     if(until>c.until)c.category=knownCategory(category);
     c.until=Math.max(c.until,until);
     c.epoch++;c.preferred=this.ticket
    }
   }else{
    // An older success, a title, or a model list cannot demonstrate
    // recovery of a failed main request. Release the trial either way.
    if(this.enteredStreak!==c.streak||this.auxiliary&&c.main)return c.until;
    c.streak=0;
    if(c.level||c.until){c.level=Math.max(0,c.level-1);c.epoch++;c.until=0}
    if(!c.level){delete c.main;delete c.category}
   }
   return c.until
  })
 }
 release(){
  this.store.update(this.id,c=>{
   if(c.preferred===this.ticket)delete c.preferred;
   if(c.lease===this.ticket){delete c.lease;delete c.expiry}
  })
 }
}
