import type {Content} from './file-content.js';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {fail} from '../core/errors.js';
import type {Job} from '../task-policy.js';
import {safeName} from './material.js';
import {recordInput,textWarning,type CopyFinding,type CopyReport} from './copy-report.js';
import {checkBinary,isBinaryAsset,scanChunks} from './binary-scan.js';
import {CopyIgnore,ruleFile,ruleFiles,readRule} from '../../shared/copy-ignore.js';

export type Files=Map<string,Content>&{excluded?:{restricted:number,limits:number,unreadable:number},copy_report?:CopyReport};
export function textFile(data:Content){
 if(!Buffer.isBuffer(data))return;
 try {if(data.includes(0))return;return new TextDecoder('utf-8',{fatal:true}).decode(data)}catch{return}
}
export function checkStoredContent(data:Content,file:string,mask=false):CopyFinding|undefined{
 if(Buffer.isBuffer(data)){
  const text=textFile(data);
  return text===undefined?checkBinary(data,file):textWarning(text,file,mask);
 }
 // Rebuild may contain the original encrypted, chunked project snapshot.
 // Consume every block so its authentication and final digest are checked.
 return scanChunks(file,data.chunks(),undefined,{stored:true,mask}).warning;
}
// A reply's report covers changed artifacts only. Check every entry on the
// new map, including unchanged inputs approved for the previous task.
export function reviewInherited(files:Files){
 delete files.copy_report;
 for(const [file,data] of files)recordInput(files,file,checkStoredContent(data,file));
}
export function readBundle(dataRoot:string,j:Pick<Job,'bundle'|'network'|'provider'|'selected_files'>):Files{
 const files:Files=new Map();if(!j.bundle)return files;
 const inbox=path.join(dataRoot,'inbox'),dir=path.join(inbox,safeName(j.bundle));
 let total=0;
 const plain=(p:string)=>{const st=fs.lstatSync(p);if(st.isSymbolicLink()||fs.realpathSync.native(p).toLowerCase()!==p.toLowerCase())fail('拒绝链接或目录联接');return st};
 plain(dataRoot);plain(inbox);plain(dir);
 const omit=new CopyIgnore(),loaded=new Set<string>();
 function loadRules(d:string,sub:string){
  if(loaded.has(sub))return;
  for(const name of ruleFiles){
   const file=path.join(d,name);
   if(!fs.lstatSync(file,{throwIfNoEntry:false}))continue;
   const st=plain(file);
   if(!st.isFile()||st.nlink!==1||st.size>1048576)fail('忽略文件必须是 1 MiB 以内的普通文件');
   try{omit.add(sub,name,readRule(fs.readFileSync(file)))}
   catch{fail('忽略规则无法读取，请核对 UTF-8 格式后再选择副本')}
  }
  loaded.add(sub);
 }
 // An online project must match a locally reviewed snapshot. The model cannot create this grant.
 let reviewed:Record<string,string>|undefined;
 if(j.network==='public-search'&&!j.selected_files){
  const permit=path.join(dataRoot,'reviewed',safeName(j.bundle)+'.json');
  if(!fs.existsSync(permit))fail('尚未授权此项目副本使用公开检索');
  plain(path.dirname(permit));plain(permit);
  const manifest=JSON.parse(fs.readFileSync(permit,'utf8'));
  if(!manifest?.files||manifest.provider!==j.provider||manifest.network!==j.network)fail('副本授权与站点不一致');
  reviewed=manifest.files
 }
 const names=new Set<string>();
 function include(rel:string,p:string,st:fs.Stats,expected?:string){
  const k=rel.normalize('NFC').toLowerCase();
  if(names.has(k))fail('材料包中文件名重复或大小写冲突');
  names.add(k);
  if(!st.isFile()||st.nlink!==1||st.size>32*1024*1024||(total+=st.size)>64*1024*1024)fail('材料包含硬链接、特殊文件或超过容量');
  const buf=fs.readFileSync(p);
  if(buf.length!==st.size||expected&&expected!==createHash('sha256').update(buf).digest('hex'))fail('已选文件有变化，请重新审核');
  const txt=textFile(buf);
  if(txt===undefined&&!isBinaryAsset(rel))fail('不支持的二进制输入');
  if(reviewed&&(txt===undefined||reviewed[rel]!==createHash('sha256').update(buf).digest('hex')))
   fail('授权后副本有变化，请重新审核');
  recordInput(files,rel,txt===undefined?checkBinary(buf,rel):textWarning(txt,rel));
  files.set(rel,buf)
 }
 function walk(d:string,sub:string){
  loadRules(d,sub);
  for(const item of fs.readdirSync(d,{withFileTypes:true})){
   const name=item.name;
   if(ruleFile(name)&&ruleFile(name)!==name&&!fs.existsSync(path.join(d,ruleFile(name)!)))
    fail('请使用小写 .gitignore、.relayignore 或 .relayprivacy 文件名');
   if(omit.excludes(sub+name,item.isDirectory()))continue;
   const rel=safeName(sub+name,item.isDirectory()),p=path.join(d,name),st=plain(p);
   if(st.isDirectory()){walk(p,rel+'/');continue}
   if(files.size>=500)fail('过滤后材料包超过 500 个文件，请补充忽略规则或分批选择');
   include(rel,p,st)
  }
 }
 if(j.selected_files){
  // Only consult the named exclusion files along the approved path.
  // Do not enumerate or read unrelated siblings.
  if(reviewed||!j.selected_files.length||j.selected_files.length>500)fail('请核对已选副本清单');
  for(const item of j.selected_files){
   const rel=safeName(item.file);
   let p=dir,sub='';
   loadRules(p,sub);
   for(const part of rel.split('/').slice(0,-1)){
    if(omit.excludes(sub+part,true))fail('已选材料命中本地忽略规则，未交付');
    p=path.join(p,part);
    if(!plain(p).isDirectory())fail('选定文件的父目录不符合要求');
    sub+=part+'/';
    loadRules(p,sub);
   }
   if(omit.excludes(rel))fail('已选材料命中本地忽略规则，未交付');
   const file=path.join(dir,rel);
   include(rel,file,plain(file),item.sha256);
  }
 }else walk(dir,'');
 if(reviewed&&files.size!==Object.keys(reviewed).length)fail('审核副本文件不完整');
 return files
}
