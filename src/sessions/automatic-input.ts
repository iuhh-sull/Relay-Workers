import {randomUUID} from 'node:crypto';
import {getLocal,setLocal} from '../permissions/live-tools.js';
import type {Store} from '../storage/database.js';

// Only the fingerprint and the operation binding are copied here. The text
// remains in the encrypted FIFO and may be withdrawn independently.
export type AutoInput={
 mid:string,delivery:string,operation:string,hash:string,grant:number,revision:number,
 implicit:boolean,attempts:number,after?:number,recovery?:string,checked?:string,wakeAttempts?:number
};
type Recent=Pick<AutoInput,'operation'|'hash'>&{until:number};
const key=(id:string)=>'auto:message:'+id;
const recentKey=(id:string)=>'message:recent:'+id;
export function autoInputs(s:Store,id:string){
 // Pre-2.3 tickets were a single, short-lived permission belonging to a
 // specific desk. Never turn those into a new durable permission.
 return getLocal<{items?:AutoInput[]}>(s,key(id))?.items??[];
}
export function saveAutoInputs(s:Store,id:string,items:AutoInput[]){
 if(items.length)setLocal(s,key(id),{items});
 else s.db.prepare('DELETE FROM meta WHERE key=?').run(key(id));
}
function recent(s:Store,id:string){
 return (getLocal<Recent[]>(s,recentKey(id))??[]).filter(v=>v.until>Date.now());
}
export function implicitOperation(s:Store,id:string,text:string){
 const hash=s.vault.digest(text);
 return autoInputs(s,id).find(v=>v.implicit&&v.hash===hash)?.operation??
  recent(s,id).find(v=>v.hash===hash)?.operation;
}
export function withdrawAutoInput(s:Store,id:string,mid?:string){
 if(!mid)return saveAutoInputs(s,id,[]);
 const items=autoInputs(s,id);
 if(items.some(v=>v.mid===mid))saveAutoInputs(s,id,items.filter(v=>v.mid!==mid));
}
export function finishAutoInput(s:Store,id:string,mid:string,outcome:'accepted'|'rejected'|'uncertain'|'archived'){
 if(outcome==='uncertain')return;
 const items=autoInputs(s,id),item=items.find(v=>v.mid===mid);
 if(!item)return;
 if((outcome==='accepted'||outcome==='archived')&&item.implicit){
  setLocal(s,recentKey(id),[{hash:item.hash,operation:item.operation,until:Date.now()+30000},...recent(s,id).slice(0,63)]);
 }
 if(outcome==='rejected'&&item.attempts<4){
  // A definitive negative receipt allows a fresh delivery ID. An unknown
  // outcome never gets this treatment, even after a restart.
  item.after=Date.now()+1000*2**item.attempts;
  item.attempts++;
  item.delivery=randomUUID();
  saveAutoInputs(s,id,items);
 }else saveAutoInputs(s,id,items.filter(v=>v.mid!==mid));
}
