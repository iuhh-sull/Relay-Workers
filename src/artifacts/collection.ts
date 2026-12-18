import {inspect} from './review.js';
import {contentHash} from '../permissions/file-content.js';
import {fail,type Files} from '../task-policy.js';
import type {RecordJob} from '../state.js';

export type Hash=string|null;
export type Bases=[string,Hash][];
export type Inheritance={
 source_id:string,source_reply:number,source_manifest:string,workspace_version:number,bases:Bases,scope?:string[]
};
export type CollectionItem={
 file:string,status:'added'|'modified'|'deleted',base:Hash,sha256:Hash,bytes:number,
 collected:boolean,merged:boolean,conflict?:boolean,reason?:string,host_sha256?:Hash
};
export function omittedCount(r:RecordJob){
 const e=r.result?.excluded;
 return e?Math.max(1,(e.restricted??0)+(e.limits??0)+(e.unreadable??0)):0;
}
export function exported(r:RecordJob){
 return !!r.result?.manifest_sha256&&!r.result.partial&&!r.result.export_error&&
  ['completed','answered','sleeping'].includes(r.status);
}
// A turn is relative to its immutable input. The project comparison instead
// starts at the latest confirmed host content, possibly from a parent copy.
// Include previous writes even if the worker has reverted to its input.
export function collectionChanges(r:RecordJob,base:Files,confirmed:Bases){
 if(!exported(r))fail('等待完整答复和成果清单后再核对');
 const {files,changes,unverified}=inspect(r,base);
 const inherited:Inheritance|undefined=r.context?.inheritance;
 const refs=new Map<string,Hash>(inherited?.bases);
 const prior=new Map(confirmed);
 const last=new Map(changes.map(c=>[c.file,c]));
 const items:CollectionItem[]=[];
 for(const file of new Set([...last.keys(),...refs.keys(),...prior.keys()])){
  const original=base.get(file),data=files.get(file);
  const recorded=last.get(file);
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
