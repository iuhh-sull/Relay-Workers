import {packageHosts} from '../../shared/compute.js';
import {standardCapacity} from '../../shared/project-capacity.js';
import {checkDelegation,computeProfile} from '../config/compute.js';
import type {RecordJob} from '../state.js';
import type {Workspace} from './workspaces.js';

export function dynamicWorkspace(w:Workspace){
 return !w.file_scope&&!w.pins&&!w.lock_manifest;
}
export function canStreamWorkspace(w:Workspace){
 return w.mode==='auto'&&dynamicWorkspace(w);
}
export function terminalCalm(r:RecordJob){
 const t=r.context?.terminal;
 return !r.retry&&!r.context?.awaitingInput&&!t?.controlled&&!t?.dirty&&!t?.uncertain&&!t?.executing&&!t?.pending?.length;
}

// Ignore patterns are ordered. Preserve every existing rule verbatim, even
// trailing spaces. New exclusions are safe, but a negation can reopen a path.
function keepsExclusions(before:string,after:string){
 if(before===after)return true;
 if(/\r(?!\n)/.test(before)||/\r(?!\n)/.test(after))return false;
 // The ignore library strips a BOM only at the start of the whole input.
 const lines=(s:string)=>s.replace(/^\uFEFF/,'').split(/\r?\n/).filter(Boolean);
 const old=lines(before);
 let i=0;
 for(const line of lines(after)){
  if(line===old[i])i++;
  else if(/^\s*!/.test(line))return false;
 }
 return i===old.length;
}
function narrowsInclude(before='',after=''){
 if(before===after)return true;
 if(/\uFEFF|\r(?!\n)/.test(before)||/\uFEFF|\r(?!\n)/.test(after))return false;
 if(!before.trim())return true;
 const lines=(s:string)=>s.split(/\r?\n/).filter(line=>line.trim()&&!line.startsWith('#'));
 const old=new Set(lines(before)),next=lines(after);
 return next.length>0&&next.every(line=>old.has(line)&&!/^\s*!/.test(line));
}

// Carry only an existing local write-back choice into the new grant.
// This does not renew directory access for any running copy.
export function canRetainWriteback(old:Workspace,next:Workspace){
 if(old.bundle!==next.bundle||old.folder!==next.folder||old.identity!==next.identity||
    old.provider!==next.provider||old.destination!==next.destination||old.assistant_id!==next.assistant_id||
    old.mode!==next.mode||next.access==='read'||old.access==='read'||old.access==='write'&&next.access==='exec'||
    !dynamicWorkspace(old)||!dynamicWorkspace(next)||
    !old.rules_sha256||old.rules_sha256!==next.rules_sha256||
    !keepsExclusions(old.ignore,next.ignore)||!narrowsInclude(old.include,next.include))return false;
 if(next.public_search&&!old.public_search||next.trust_instructions&&!old.trust_instructions||
    next.include_skills&&!old.include_skills||next.notes.some(file=>!old.notes.includes(file)))return false;
 const a=old.capacity??standardCapacity,b=next.capacity??standardCapacity;
 if(b.files>a.files||b.file_mib>a.file_mib||b.total_mib>a.total_mib)return false;
 try{
  const profile=computeProfile(next.compute);
  if(profile.image!==(old.compute?.image??'default')||profile.revision!==old.compute?.revision)return false;
  // A saved profile replaces the old one. Omitted package hosts revert to
  // the defaults, unlike a job override which inherits the previous list.
  if(profile.packages&&!profile.package_hosts)profile.package_hosts=[...packageHosts];
  checkDelegation(profile,old.compute);
 }catch{return false}
 return true;
}
