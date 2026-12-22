import {legacyChain,legacyKey} from '../permissions/inherited-access.js';
import type {Store} from '../storage/database.js';
import {workspaceLayer,type RecordJob,type WorkspaceLayer} from '../state.js';
import {getLocal,setLocal} from '../permissions/live-tools.js';
import {syncedSince,unpublishedSyncFiles} from '../runtime/workspace-sync-state.js';
import type {Bases} from '../artifacts/collection.js';
import {contentHash} from '../permissions/file-content.js';
import type {Files} from '../task-policy.js';
import {interruptedWrites} from './merge-undo.js';
import {current} from '../sessions/records.js';

function unresolved(s:Store,id:string){
 const sync=getLocal<{unverified?:string[],operation:string,state:string,layer?:WorkspaceLayer}>(s,'workspace:sync:'+id);
 return unpublishedSyncFiles(s,id,sync);
}
// Before pending paths were captured at fork time, a later successful
// retry in the parent could erase the only record of an uncertain write.
// The event stream orders both commits even when their timestamps tie.
function* laterInputs(s:Store,parent:RecordJob,child:RecordJob){
 const layers:WorkspaceLayer[]=parent.context?.workspaceLayers??[];
 const bases=new Set<string>(child.context?.inheritance?.bases.map(([file]:[string,unknown])=>file));
 if(!layers.length||!bases.size)return;
 const earlier=new Set<string>();
 const facts=s.db.prepare(`SELECT f.* FROM facts f JOIN events e ON e.job=f.job AND e.seq=f.seq
  WHERE f.job=? AND f.kind='approval' AND e.rowid < (SELECT rowid FROM events WHERE job=? AND seq=1)`);
 for(const row of facts.iterate(parent.id,child.id)){
  const label=['fact',parent.id,row.seq,row.generation,row.id,'approval'].join(':');
  const {data}=s.vault.open<{data:{action?:string,hash?:string,operation?:string}}>(label,row.body);
  if(data.action==='workspace_sync'&&data.hash)earlier.add(data.operation+':'+data.hash);
 }
 for(const layer of layers){
  if(earlier.has(layer.operation+':'+layer.hash))continue;
  for(const file of workspaceLayer(parent.id,layer,{lazy:true}).keys())if(bases.has(file))yield file;
 }
}
// Walk old copies from the first known source toward the child. An
// acknowledged refresh clears only the corresponding input on that branch.
function inheritedState(s:Store,r:RecordJob){
 const {parents,unverified,lineage,blocked}=legacyChain(s,r);
 const pending=new Set(unverified);
 for(let i=parents.length-1;i>=0;i--){
  for(const file of unresolved(s,parents[i].id))pending.add(file);
  const child=parents[i-1]??r;
  for(const file of laterInputs(s,parents[i],child))pending.add(file);
  if(pending.size)for(const file of syncedSince(child,0))pending.delete(file);
 }
 if(!r.context?.inheritance?.lineage&&pending.size&&!parents.length)
  for(const file of syncedSince(r,0))pending.delete(file);
 return {lineage,blocked,unverified:[...pending]};
}
export function pendingFiles(s:Store,r:RecordJob){
 return [...new Set([...inheritedState(s,r).unverified,...unresolved(s,r.id)])];
}
export function preserveSource(s:Store,r:RecordJob,id:string){
 const proof=r.context?.inheritance;
 if(proof?.source_id===id&&!proof.lineage)setLocal(s,legacyKey(r.id),inheritedState(s,r));
}

// Keep comparison proofs only for as long as a descendant exists. Names,
// contents and undo data are not required to compare a purged receipt.
export const comparisonKey=(id:string)=>'inheritance:confirmed:'+id;
// A pre-upgrade journal has no event cursor. A later accepted layer can
// supersede it only for paths actually present in that sealed layer.
// When both clocks coincide require a fresh local decision.
const unknownOrder=-1;
function recoverBases(s:Store,id:string,bases:Bases,changed:Set<string>,times?:Map<string,number>,reviews?:Map<string,string>):Bases{
 const pending=new Map([...interruptedWrites(s,id)].map(e=>[e.file,e]));
 if(!pending.size)return bases;
 for(const {file,batch} of pending.values())reviews?.set(file,batch);
 const result=new Map(bases);
 const layers:WorkspaceLayer[]=current(s,id).context?.workspaceLayers??[];
 if(layers.length){
  const accepted=new Map<string,{at:number,cursor:number}>();
  const facts=s.db.prepare(`SELECT f.*,e.at,e.rowid AS cursor FROM facts f JOIN events e ON e.job=f.job AND e.seq=f.seq
   WHERE f.job=? AND f.kind='approval'`);
  for(const row of facts.iterate(id)){
   const label=['fact',id,row.seq,row.generation,row.id,'approval'].join(':');
   const {data}=s.vault.open<{data:{action?:string,hash?:string,operation?:string}}>(label,row.body);
   if(data.action==='workspace_sync'&&data.hash)
    accepted.set(data.operation+':'+data.hash,{at:Number(row.at),cursor:Number(row.cursor)});
  }
  for(const layer of [...layers].reverse()){
   const sync=accepted.get(layer.operation+':'+layer.hash);
   const files=workspaceLayer(id,layer,{lazy:true});
   for(const [file,entry] of pending){
    const data=files.get(file);
    if(!data)continue;
    if(sync&&sync.at>entry.at){
     result.set(file,contentHash(data));
     times?.set(file,sync.cursor);
    }else{
     result.set(file,entry.after);
     if(!sync||sync.at===entry.at)changed.add(file);
     times?.set(file,unknownOrder);
    }
    pending.delete(file);
   }
   if(!pending.size)break;
  }
 }
 for(const {file,after} of pending.values()){
  result.set(file,after);
  times?.set(file,unknownOrder);
 }
 return [...result];
}
function receipt(s:Store,id:string){
 const last=getLocal<{confirmed:Bases,writtenAt?:[string,number][]}>(s,'collection:'+id);
 const times=new Map(last?.writtenAt);
 const uncertain=new Set<string>();
 const confirmed=recoverBases(s,id,last?.confirmed??[],uncertain,times);
 return {confirmed,writtenAt:[...times],uncertain};
}
const token=(s:Store,id:string,file:string,hash?:string|null)=>s.vault.digest(JSON.stringify([id,file,hash]));
export function preserveComparisons(s:Store,id:string){
 const last=receipt(s,id),times=new Map(last?.writtenAt);
 // A sealed empty list records that removal found no writes. Older
 // installations discarded that distinction along with pending batches.
 setLocal(s,comparisonKey(id),last.confirmed.map(([file,hash])=>
  [token(s,id,file),token(s,id,file,hash),times.get(file)??0,last.uncertain.has(file),true]));
}

// An ancestor can finish writing a version after the child was created.
// Advance only to the exact input inherited by this task, never to arbitrary
// newer parent data. A local refresh or receipt takes precedence.
export function branchBases(s:Store,r:RecordJob,base:Files,own:Bases,lineage:string[],only?:string){
 const inherited:Bases=r.context?.inheritance?.bases??[];
 const changed=new Set<string>(),advanced:Bases=[];
 const reviews=new Map<string,string>();
 own=recoverBases(s,r.id,own,changed,undefined,reviews);
 const remaining=new Map(inherited.filter(([file])=>!only||file===only));
 for(const [file] of own)remaining.delete(file);
 if(remaining.size)for(const file of syncedSince(r,0))remaining.delete(file);
 if(!remaining.size)return {bases:own,changed,reviews};
 for(const file of r.context?.inheritance?.diverged??[])if(remaining.has(file))changed.add(file);
 const fork=Number(s.db.prepare('SELECT rowid FROM events WHERE job=? AND seq=1').get(r.id)?.rowid??0);
 let missingSource=false;
 for(const id of lineage){
  if(!remaining.size)break;
  const last=receipt(s,id),live=new Map(last?.confirmed),times=new Map(last?.writtenAt);
  const saved=getLocal<[string,string,number?,boolean?,boolean?][]>(s,comparisonKey(id));
  if(saved?.length&&!saved[0][4])missingSource=true;
  const past=new Map(saved?.map(([path,hash,at,uncertain])=>[path,{hash,at,uncertain}]));
  if(!live.size&&!past.size){
   if(!saved&&!s.db.prepare('SELECT 1 FROM tasks WHERE id=?').get(id))missingSource=true;
   continue;
  }
  for(const [file,original] of remaining){
   const previous=past.size?past.get(token(s,id,file)):undefined;
   if(!previous&&!live.has(file))continue;
   // A matching input alone cannot order two old, simultaneous changes.
   // Keep that uncertainty across ancestry and removal of the source.
   if(previous?.uncertain||last.uncertain.has(file)){
    changed.add(file);
    remaining.delete(file);
    continue;
   }
   const matches=(hash:string|null)=>previous?previous.hash===token(s,id,file,hash):live.get(file)===hash;
   if(matches(original)){
    // Restoring the old bytes in a newer answer is a fresh host decision.
    // It does not authorize a previously forked copy to replay its output.
    const at=previous?.at??times.get(file);
    if(at===unknownOrder||at&&at>=fork)changed.add(file);
    continue;
   }
   const data=base.get(file),input=data?contentHash(data):null;
   if(matches(input))advanced.push([file,input]);
   else changed.add(file);
   remaining.delete(file);
  }
 }
 // Neither the original contents nor an absent file can prove that an
 // earlier host write was never rolled back. Scope this to inherited
 // paths that have no later comparison, refresh or explicit resolution.
 if(missingSource)for(const file of remaining.keys())changed.add(file);
 return {bases:advanced.length?[...own,...advanced]:own,changed,reviews};
}
