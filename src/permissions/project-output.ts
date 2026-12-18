import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {CopyIgnore,readRule,ruleFiles} from '../../shared/copy-ignore.js';
import {MiB,standardCapacity} from '../../shared/project-capacity.js';
import {fail} from '../core/errors.js';
import {safeName} from './material.js';
import {isProjectInstruction,ordinary,projectDirectory,readBytes,readChunks} from './project-source.js';
import type {Workspace} from './workspaces.js';
import type {Job} from '../task-policy.js';

export function projectOutput(w:Workspace,j:Job,included?:string[]){
 const allowed=[w.file_scope,j.selected_files?.map(f=>f.file),included].map(names=>names&&new Set(names));
 const limit=(w.capacity??standardCapacity).file_mib*MiB;
 const check=()=>{
  if(projectDirectory(w.folder).id!==w.identity)fail('原工作区已更换');
 };
 check();
 // Check the current ignore files along this path only. A file absent
 // from the initial copy is never permission to replace an existing one.
 function locate(name:string,create=false,readOnly=false){
  const parts=safeName(name).split('/');
  if(allowed.some(scope=>scope&&!scope.has(name)))fail('文件超出授权清单');
  const permittedSkill=readOnly&&w.include_skills&&parts.includes('.agents');
  if(!w.trust_instructions&&!permittedSkill&&(parts.includes('.agents')||isProjectInstruction(name)&&!w.notes.includes(name)))
   fail('项目说明或技能未授权写回');
  const rules=new CopyIgnore(w.ignore);
  check();
  let sub='',parent=w.folder;
  for(const part of parts){
   const dir=ordinary(parent,true);
   for(const rule of ruleFiles){
    const file=path.join(parent,rule);
    if(!fs.lstatSync(file,{throwIfNoEntry:false}))continue;
    const st=ordinary(file);
    if(st.size>MiB)fail('项目忽略文件过大');
    rules.add(sub,rule,readRule(readBytes(file,st)));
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
 function write(file:string,data:Buffer,expected:string|null){
  if(data.length>limit)fail('成果超出工作区单文件容量');
  const dest=locate(file,true),parent=path.dirname(dest);
  const before=ordinary(parent,true);
  const temp=path.join(parent,'.relay-'+randomUUID()+'.tmp');
  let pending=false;
  try{
   const fd=fs.openSync(temp,'wx',0o600);
   pending=true;
   try{
    fs.writeFileSync(fd,data);
    fs.fsyncSync(fd);
   }finally{fs.closeSync(fd)}
   const staged=ordinary(temp);
   if(!readBytes(temp,staged).equals(data))fail('写回缓存有变化');
   const now=inspect(file);
   const end=ordinary(parent,true);
   if(before.dev!==end.dev||before.ino!==end.ino||now.hash!==expected)fail('写回前本机文件有变化');
   if(now.hash===null){
    // Exclusive creation cannot overwrite a file added during inspection.
    // The temporary content is independent of both task and input storage.
    fs.copyFileSync(temp,dest,fs.constants.COPYFILE_EXCL);
   }else{
    fs.chmodSync(temp,now.mode);
    const st=ordinary(dest);
    if(st.dev!==now.stamp?.dev||st.ino!==now.stamp.ino||st.ctimeNs!==now.stamp.ctimeNs)
     fail('写回前本机文件有变化');
    fs.renameSync(temp,dest);
    pending=false;
   }
  }finally{
   if(pending){
    const after=ordinary(parent,true);
    if(before.dev===after.dev&&before.ino===after.ino)fs.unlinkSync(temp);
   }
  }
 }
 return {inspect,write,allowInheritance:(name:string)=>locate(name,false,true)};
}
