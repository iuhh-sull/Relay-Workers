import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {dataRoot} from '../config/paths.js';
import {fail,state} from '../policy.js';

export const digest=(bytes:string|Buffer)=>createHash('sha256').update(bytes).digest('hex');
export const json=(b:Buffer)=>JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(b));
export type ArchiveFile={name:string,bytes:number,sha256:string};
const MiB=1024*1024;

// Only the selected export is a source. Never consult task.folder, a running
// process, the real v1 data root or arbitrary files found by recursive walking.
export function source(directory:string){
 const root=path.resolve(directory);
 const inside=(base:string,target:string)=>{
  const rel=path.relative(base,target);
  return !path.isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+path.sep);
 };
 const live=path.resolve(state),prior=path.join(path.dirname(live),'CodexWorkers');
 if(!directory.trim()||[live,prior,dataRoot].some(p=>inside(p,root)||inside(root,p)))
  fail('请使用独立的旧版导出目录');
 const files=new Map<string,Buffer>();
 let total=0;
 function checked(name:string,dir:boolean){
  const file=path.resolve(root,name);
  if(!inside(root,file))fail('导出路径无效');
  const st=fs.lstatSync(file);
  if(st.isSymbolicLink()||path.relative(file,fs.realpathSync.native(file))!==''||
     (dir?!st.isDirectory():!st.isFile()||st.nlink!==1))fail('导出目录包含链接或特殊文件');
  return {file,st};
 }
 checked('',true);
 function list(name:string){
  const {file}=checked(name,true);
  const names=fs.readdirSync(file);
  if(names.length>10000)fail('请将导出目录拆分为较小批次');
  return names.sort();
 }
 function load(name:string,maxMiB=8){
  const {file,st}=checked(name,false);
  if(st.size>maxMiB*MiB||(total+=st.size)>128*MiB||files.size>=20000)
   fail('导出文件过大或过多，请拆分任务后导入');
  const fd=fs.openSync(file,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW??0));
  try{
   const opened=fs.fstatSync(fd);
   if(opened.dev!==st.dev||opened.ino!==st.ino||opened.nlink!==1||opened.size!==st.size)
    fail('读取期间文件已变化');
   const data=Buffer.alloc(st.size);
   let offset=0;
   while(offset<data.length){
    const n=fs.readSync(fd,data,offset,data.length-offset,offset);
    if(!n)fail('导出文件被截断');
    offset+=n;
   }
   const after=fs.fstatSync(fd);
   if(after.size!==st.size||after.ctimeMs!==st.ctimeMs)fail('导出文件读取期间发生变化');
   files.set(name,data);
   return data;
  }finally{fs.closeSync(fd)}
 }
 return {files,list,load};
}
export function inventory(files:Map<string,Buffer>):ArchiveFile[]{
 return [...files.keys()].sort().map(name=>{
  const data=files.get(name)!;
  return {name,bytes:data.length,sha256:digest(data)};
 });
}
