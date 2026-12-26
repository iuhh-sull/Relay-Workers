import {allowFiles} from './copy-filter.js';
import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {CopyIgnore,readRule,ruleFiles} from '../../shared/copy-ignore.js';
import {MiB,standardCapacity} from '../../shared/project-capacity.js';
import {fail} from '../core/errors.js';
import {safeName} from './material.js';
import {isProjectInstruction,ordinary,projectDirectory,readBytes,readChunks,readProjectSource} from './project-source.js';
import {projectSourceOptions,type Workspace} from './workspaces.js';
import type {Job} from '../task-policy.js';

export function projectOutput(w:Workspace,j:Job,included?:string[]){
 const includedPath=allowFiles(w.include);
 const allowed=[w.file_scope,w.pins?.map(p=>p.file),j.selected_files?.map(f=>f.file),included].map(names=>names&&new Set(names));
 if(w.lock_manifest&&!w.pins?.length)fail('工作区缺少锁定的文件清单，请重新预览');
 const limit=(w.capacity??standardCapacity).file_mib*MiB;
 const check=()=>{
  if(projectDirectory(w.folder).id!==w.identity)fail('原工作区已更换');
 };
 check();
 // A removed ignore rule cannot grant a new output path. Restrict explicit
 // file grants to their own ancestors, without enumerating sibling folders.
 const directoryRules=w.rules_sha256&&!allowed.some(Boolean)?
  readProjectSource(w.folder,{...projectSourceOptions(w),rulesOnly:true}).directoryRules:undefined;
 const inheritedRules=new CopyIgnore(w.ignore),parents=new Map<string,fs.BigIntStats>();
 function locate(name:string,create=false,readOnly=false){
  const parts=safeName(name).split('/');
  if(!includedPath(name)||allowed.some(scope=>scope&&!scope.has(name)))fail('文件超出授权清单');
  const permittedSkill=readOnly&&w.include_skills&&parts.includes('.agents');
  if(!w.trust_instructions&&!permittedSkill&&(parts.includes('.agents')||isProjectInstruction(name)&&!w.notes.includes(name)))
   fail('项目说明或技能未授权写回');
  if(directoryRules?.excludes(name))fail('项目忽略规则已排除该文件');
  // A sealed copy can contain a new path below a host link. Check every
  // ancestor and cache it for this read-only batch. Writes and conflict
  // checks always reopen the current directory and rules.
  const rules=readOnly?inheritedRules:new CopyIgnore(w.ignore);
  if(!readOnly)check();
  let sub='',parent=w.folder;
  for(const part of parts){
   let dir=readOnly?parents.get(sub):undefined;
   if(!dir){
    dir=ordinary(parent,true);
    for(const rule of ruleFiles){
     const file=path.join(parent,rule);
     if(!fs.lstatSync(file,{throwIfNoEntry:false}))continue;
     const st=ordinary(file);
     if(st.size>MiB)fail('项目忽略文件过大');
     rules.add(sub,rule,readRule(readBytes(file,st)));
    }
    if(readOnly)parents.set(sub,dir);
   }
   if(rules.excludes(sub+part,sub+part!==name))fail('项目忽略规则已排除该文件');
   if(sub+part===name)break;
   sub+=part+'/';
   const next=path.join(parent,part);
   if(!fs.lstatSync(next,{throwIfNoEntry:false})){
    if(!create){
     if(rules.excludes(name))fail('项目忽略规则已排除该文件');
     break;
    }
    check();
    const current=ordinary(parent,true);
    if(current.dev!==dir.dev||current.ino!==dir.ino)fail('原工作区已更换');
    fs.mkdirSync(next,{mode:0o700});
   }
   parent=next;
  }
  return path.join(w.folder,name);
 }
 function inspect(file:string){
  const dest=locate(file);
  if(!fs.lstatSync(dest,{throwIfNoEntry:false}))return {hash:null,mode:0o600,stamp:undefined};
  const st=ordinary(dest);
  if(st.size>limit)fail('本机文件已超过工作区容量');
  const h=createHash('sha256');
  for(const bytes of readChunks(dest,st))h.update(bytes);
  return {hash:h.digest('hex'),mode:Number(st.mode&0o777n),stamp:st};
 }
 function write(file:string,data:Buffer,expected:string|null,createMode?:number){
  if(data.length>limit)fail('成果超出工作区单文件容量');
  const dest=locate(file,true),parent=path.dirname(dest);
  const before=ordinary(parent,true);
  const temp=path.join(parent,'.relay-'+randomUUID()+'.tmp');
  let pending:fs.BigIntStats|undefined;
  function ownedTemp(){
   const now=fs.lstatSync(temp,{bigint:true,throwIfNoEntry:false});
   return !!pending&&!!now&&now.isFile()&&now.nlink===1n&&now.dev===pending.dev&&
    now.ino===pending.ino&&now.ctimeNs===pending.ctimeNs&&now.size===pending.size;
  }
  try{
   const fd=fs.openSync(temp,'wx',0o600);
   try{
    fs.writeFileSync(fd,data);
    if(expected===null&&createMode!==undefined)fs.fchmodSync(fd,createMode&0o777);
    fs.fsyncSync(fd);
   }finally{
    try{pending=fs.fstatSync(fd,{bigint:true})}finally{fs.closeSync(fd)}
   }
   const staged=ordinary(temp);
   if(!pending||staged.dev!==pending.dev||staged.ino!==pending.ino)fail('写回缓存有变化');
   // A replacement or an in-place edit between closing our descriptor
   // and verifying the path must not become eligible for cleanup.
   pending=undefined;
   if(!readBytes(temp,staged).equals(data))fail('写回缓存有变化');
   pending=staged;
   const now=inspect(file);
   const end=ordinary(parent,true);
   if(before.dev!==end.dev||before.ino!==end.ino||now.hash!==expected)fail('写回前本机文件有变化');
   if(!ownedTemp())fail('写回缓存有变化');
   if(now.hash===null){
    // Exclusive creation cannot overwrite a file added during inspection.
    // The temporary content is independent of both task and input storage.
    fs.copyFileSync(temp,dest,fs.constants.COPYFILE_EXCL);
   }else{
    fs.chmodSync(temp,now.mode);
    const ready=ordinary(temp);
    if(ready.dev!==staged.dev||ready.ino!==staged.ino)fail('写回缓存有变化');
    pending=ready;
    const st=ordinary(dest);
    if(st.dev!==now.stamp?.dev||st.ino!==now.stamp.ino||st.ctimeNs!==now.stamp.ctimeNs)
     fail('写回前本机文件有变化');
    fs.renameSync(temp,dest);
    pending=undefined;
   }
  }finally{
   if(pending){
    const after=ordinary(parent,true);
    if(before.dev===after.dev&&before.ino===after.ino&&ownedTemp())fs.unlinkSync(temp);
   }
  }
 }
 function beforeWrite(file:string,expected:string|null){
  const dest=locate(file);
  if(expected===null){
   if(fs.lstatSync(dest,{throwIfNoEntry:false}))fail('写回前本机文件有变化');
   return null;
  }
  const st=ordinary(dest);
  if(st.size>Math.min(limit,32*MiB))fail('原文件超出可恢复容量，请手动核对');
  const data=readBytes(dest,st);
  if(createHash('sha256').update(data).digest('hex')!==expected)fail('写回前本机文件有变化');
  return data;
 }
 // The caller needs either confirmed undo of an addition or an explicit
  // deletion policy and a durable backup of the matching version.
 function removeAddition(file:string,expected:string){
  const dest=locate(file),prior=inspect(file);
  if(!prior.stamp||prior.hash!==expected)fail('文件已有后续修改');
  const st=ordinary(locate(file));
  if(st.dev!==prior.stamp.dev||st.ino!==prior.stamp.ino||st.ctimeNs!==prior.stamp.ctimeNs)
   fail('文件已有后续修改');
  fs.unlinkSync(dest);
 }
 return {inspect,write,beforeWrite,removeAddition,allowInheritance:(name:string)=>locate(name,false,true)};
}
