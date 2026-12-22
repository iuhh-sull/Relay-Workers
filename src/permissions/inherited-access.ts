import type {RecordJob} from '../state.js';
import type {Inheritance} from '../artifacts/collection.js';
import type {Store} from '../storage/database.js';
import {fail} from '../core/errors.js';
import {getLocal} from './live-tools.js';
import {access} from './task.js';
import {accessLevels} from './workspaces.js';
import {checkDelegation} from '../config/compute.js';
import type {Job} from '../task-policy.js';

export function requireInheritedAccess(source:Job,job:Job){
 const from=access(source),to=access(job);
 if(!from||!to||accessLevels.indexOf(to)>accessLevels.indexOf(from)||
    job.network==='public-search'&&source.network!=='public-search'||
    to==='exec'&&source.command_review&&!job.command_review)
  fail('继承不能扩大来源任务的权限，请按原权限继续或另开独立任务');
 if(job.compute)checkDelegation(job.compute,source.compute);
}

export const legacyKey=(id:string)=>'inheritance:legacy:'+id;
type Pin={lineage:string[],unverified:string[],blocked:boolean};
export function legacyChain(s:Store,r:RecordJob){
 const lineage:string[]=[],parents:RecordJob[]=[],seen=new Set([r.id]);
 let child=r,blocked=false,unverified:string[]=[];
 for(;;){
  const proof:Inheritance|undefined=child.context?.inheritance;
  if(!proof)break;
  if(proof.lineage){
   lineage.push(...proof.lineage);
   unverified=proof.unverified??[];
   break;
  }
  const pin=getLocal<Pin>(s,legacyKey(child.id));
  if(pin){
   lineage.push(...pin.lineage);
   blocked||=pin.blocked;
   unverified=pin.unverified;
   break;
  }
  const id=proof.source_id;
  if(seen.has(id))fail('继承来源关系不一致');
  seen.add(id);
  lineage.push(id);
  const row=s.db.prepare('SELECT body,write_event FROM tasks WHERE id=?').get(id);
  if(!row){
   // Without the source or a verified pin we cannot prove the original
   // access level, even when the inherited copy has no changed paths.
   blocked=true;
   unverified=proof.bases.map(([file])=>file);
   break;
  }
  const source=s.vault.open<RecordJob>('task:'+id+':'+row.write_event,row.body);
  if(source.id!==id||source.job.bundle!==child.job.bundle)fail('继承来源与工作区不一致');
  try{requireInheritedAccess(source.job,child.job)}catch{blocked=true}
  parents.push(source);
  child=source;
 }
 return {lineage,parents,unverified,blocked};
}
