import {currentCopy} from './review.js';
import {contentHash} from '../permissions/file-content.js';
import {fail,type Files} from '../task-policy.js';
import {answerInputLayers,type RecordJob} from '../state.js';
import {syncedSince} from '../runtime/workspace-sync-state.js';

export type Hash=string|null;
export type Bases=[string,Hash][];
export type Inheritance={
 source_id:string,source_reply:number,source_manifest:string,workspace_version:number,bases:Bases,scope?:string[],
 lineage?:string[],unverified?:string[],diverged?:string[]
};
export type CollectionItem={
 file:string,status:'added'|'modified'|'deleted',base:Hash,sha256:Hash,bytes:number,
 collected:boolean,merged:boolean,conflict?:boolean,reason?:string,host_sha256?:Hash,undone?:boolean,reapply?:string,review?:string
};
export function omittedCount(r:RecordJob){
 const e=r.result?.excluded;
 return e?Math.max(1,(e.restricted??0)+(e.limits??0)+(e.unreadable??0)):0;
}
export function exported(r:RecordJob){
 return !!r.result?.manifest_sha256&&!r.result.partial&&!r.result.export_error&&
  ['completed','answered','sleeping'].includes(r.status);
}
// Legacy sync published the new input but left the write receipt untouched.
// Use that receipt's own answer, not the new answer currently being saved.
// Modern sync updates confirmed entries atomically with the accepted layer.
export function collectionBases(r:RecordJob,base:Files,last?:{confirmed:Bases,base_layers?:number,reply:number,manifest:string}):Bases{
 if(!last?.confirmed.length)return [];
 // The old writer may also leave a previous version pin unchanged if a
 // project was rolled back between releases. Trust only an exact match.
 if((last.base_layers??0)===(r.context?.workspaceLayers?.length??0))return last.confirmed;
 const count=last.base_layers??answerInputLayers({...r,reply:last.reply,result:{manifest_sha256:last.manifest}});
 if(count===undefined)fail('缺少写回记录对应的同步版本，请核对原任务');
 const changed=syncedSince(r,count);
 return last.confirmed.map(([file,hash])=>{
  if(!changed.has(file))return [file,hash];
  const input=base.get(file);
  if(!input)fail('同步后的文件不在副本内，请核对原任务');
  return [file,contentHash(input)];
 });
}
// A turn is relative to its immutable input. The project comparison instead
// starts at the latest confirmed host content, possibly from a parent copy.
// Include previous writes even if the worker has reverted to its input.
export function collectionChanges(r:RecordJob,base:Files,confirmed:Bases){
 if(!exported(r))fail('等待完整答复和成果清单后再核对');
 const {files,changes,unverified}=currentCopy(r,base);
 const inherited:Inheritance|undefined=r.context?.inheritance;
 const refs=new Map<string,Hash>(inherited?.bases);
 // Pre-lineage copies recorded the parent's original hashes even after
 // the child accepted a newer host input. A later child write still wins.
 if(refs.size&&!inherited?.lineage&&r.context?.workspaceLayers?.length)
  for(const file of syncedSince(r,0))refs.delete(file);
 const prior=new Map(confirmed);
 const last=new Map(changes.map(c=>[c.file,c]));
 const items:CollectionItem[]=[];
 for(const file of new Set([...last.keys(),...refs.keys(),...prior.keys()])){
  const original=base.get(file),data=files.get(file);
  const recorded=last.get(file);
  // An omitted path may be unchanged, edited or missing. Previous receipts
  // alone must never turn a truncated listing into a reported deletion.
  if(!recorded&&r.result.excluded)continue;
  const hash=recorded?recorded.sha256:data?contentHash(data):null;
  const initial=refs.has(file)?refs.get(file)!:original?contentHash(original):null;
  const expected=prior.has(file)?prior.get(file)!:initial;
  if(!recorded&&expected===hash&&!refs.has(file))continue;
  if(!recorded&&expected===null&&hash===null&&initial===null)continue;
  const collected=hash===null||!!data&&contentHash(data)===hash;
  items.push({file,status:hash===null?'deleted':initial===null?'added':'modified',
   base:expected,sha256:hash,bytes:recorded?.bytes??data?.length??0,collected,merged:false});
 }
 return {files,items,omitted:omittedCount(r),unverified};
}
