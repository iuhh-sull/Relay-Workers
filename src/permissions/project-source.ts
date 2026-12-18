import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {CopyIgnore,readRule,ruleFile,ruleFiles} from '../../shared/copy-ignore.js';
import {localPath} from '../config/location.js';
import {dataRoot,root,state} from '../config/paths.js';
import {fail,WorkerError} from '../core/errors.js';
import {textFile,type Files} from './bundle.js';
import {checkText,safeName} from './material.js';
import {addRestricted,recordInput,emptyCopyReport,textWarning,type CopyFinding} from './copy-report.js';
import {BinaryFinding,checkBinary,isBinaryAsset,scanChunks} from './binary-scan.js';

import {MiB,standardCapacity,validCapacity,type ProjectCapacity} from '../../shared/project-capacity.js';
import {blockBytes,type Content,type StreamFile} from './file-content.js';
const skill=/(?:^|\/)\.agents\/skills\/[^/]+\/(?:[^/]+\/)*SKILL\.md$/i;
const source=/\.(?:[cm]?[jt]sx?|pyi?|ps1|rs|go|java|kt|c(?:pp|xx|s)?|h(?:pp)?|swift|lua|sh|rb|php|html?|css|vue|svelte|sql|glsl|wgsl|gd|json|toml|ya?ml|md|txt)$/i;
const note=/(?:^|\/)(?:AGENTS\.md|MEMORY\.md|RULES\.md|SKILL\.md|rules\/(?:[^/]+\/)*[^/]+\.md)$/i;
export const isProjectInstruction=(file:string)=>note.test(file);
const digest=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex');
const changed='项目文件已变化，请重新导入';
const unavailable='请选择本机普通项目文件夹，避开盘符根目录、链接及 Relay 安装和数据目录';
type Selection={file:string,sha256?:string};
export type ProjectSourceOptions={
 selected?:readonly Selection[],notes?:readonly string[],ignore?:string,expectedIdentity?:string,capacity?:ProjectCapacity,
 additionalTo?:ReadonlyMap<string,Content>,include_skills?:boolean,trust_instructions?:boolean,preview?:boolean
};
type Preview={file:string,text:string,truncated:boolean};

function contains(parent:string,child:string){
 const rel=path.relative(parent,child);
 return !path.isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+path.sep);
}
function ordinary(file:string,directory=false){
 const st=fs.lstatSync(file,{bigint:true});
 if((directory?!st.isDirectory():!st.isFile()||st.nlink!==1n)||
    path.relative(fs.realpathSync.native(file),file)!=='')fail('项目不能包含链接、目录联接或特殊文件');
 return st;
}
function identity(folder:string){
 const st=ordinary(folder,true);
 return digest([folder,st.dev,st.ino,st.birthtimeNs].join('\0'));
}
function projectDirectory(value:string){
 if(!localPath(value))fail(unavailable);
 const folder=path.resolve(value);
 const reserved=[root,state,dataRoot,path.join(path.dirname(state),'CodexWorkerVaultV2'),
  path.join(path.dirname(state),'CodexWorkers')];
 if(folder===path.parse(folder).root||reserved.some(d=>contains(folder,d)||contains(d,folder)))fail(unavailable);
 try{return {folder,id:identity(folder)}}catch{fail(unavailable)}
}

// Check the opened descriptor too. Limit reads to the size checked before
// opening, even if another process replaces or grows a file during import.
function* readChunks(filename:string,st:fs.BigIntStats){
 const flags=fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW??0)|(fs.constants.O_NONBLOCK??0);
 const fd=fs.openSync(filename,flags);
 const verify=(now:fs.BigIntStats)=>{
  if(now.dev!==st.dev||now.ino!==st.ino||now.size!==st.size||now.ctimeNs!==st.ctimeNs||
    now.nlink!==1n||!now.isFile())fail(changed);
 };
 try{
  verify(fs.fstatSync(fd,{bigint:true}));
  const size=Number(st.size);
  for(let offset=0;offset<size;){
   const data=Buffer.allocUnsafe(Math.min(blockBytes,size-offset));
   let read=0;
   while(read<data.length){
    const n=fs.readSync(fd,data,read,data.length-read,offset+read);
    if(!n)fail(changed);
    read+=n;
   }
   offset+=read;
   yield data;
  }
  verify(fs.fstatSync(fd,{bigint:true}));
  verify(ordinary(filename));
 }finally{fs.closeSync(fd)}
}

function readBytes(filename:string,st:fs.BigIntStats){
 const pieces=[...readChunks(filename,st)];
 return pieces.length===1?pieces[0]:Buffer.concat(pieces);
}

// Inspect a bounded window on both sides of every block boundary. The
// descriptor is validated again when encrypted staging consumes the file.
function streamEntry(file:string,filename:string,st:fs.BigIntStats){
 const chunks=()=>readChunks(filename,st);
 const hash=createHash('sha256');
 const {text,warning}=scanChunks(file,chunks(),part=>hash.update(part));
 const item:StreamFile={length:Number(st.size),sha256:hash.digest('hex'),chunks,text};
 return {item,warning};
}

// The caller owns the local grant. No source path, absolute or relative,
// is persisted here. A reusable grant can pin the directory identity.
export function readProjectSource(value:string,options:ProjectSourceOptions={}){
 const {folder,id}=projectDirectory(value);
 if(options.expectedIdentity!==undefined&&id!==options.expectedIdentity)fail('原项目文件夹已经更换，请重新确认');
 const {selected,ignore='',capacity=standardCapacity}=options;
 if(!validCapacity(capacity))fail('请核对副本容量');
 const maxCount=capacity.files,maxFile=capacity.file_mib*MiB,maxBytes=capacity.total_mib*MiB;
 if(selected&&(!selected.length||selected.length>maxCount))fail('请选择 1 至 '+maxCount+' 个文件');
 const existing=options.additionalTo;
 const occupied=new Set<string>();
 let priorBytes=0;
 if(existing)for(const [file,data] of existing){
  occupied.add(file.normalize('NFC').toLowerCase());
  priorBytes+=data.length;
 }
 // Trust is a workspace policy, not a list of filenames captured at preview.
 // It applies only to candidates inside the current file and ignore scopes.
 const trusted=options.trust_instructions===true;
 const includeSkills=trusted||options.include_skills!==false;
 const enabled=new Set(trusted?[]:options.notes??[]);
 if(enabled.size>maxCount||[...enabled].some(file=>!note.test(safeName(file))))fail('请核对项目说明清单');
 if(ignore.length>131072||ignore.includes('\0'))fail('请核对本次忽略规则');
 const policy=new CopyIgnore(ignore),loaded=new Set<string>();
 const files:Files=new Map<string,Content>(),notes:Preview[]=[],names=new Set<string>();
 const skipped={ignored:0,oversize:0,limit:0,unsafe:0};
 function restrict(file:string,reason:CopyFinding['reason']){
  skipped.unsafe++;
  // Local preview only. Never echo sensitive path fragments, system errors
  // (which can include absolute paths) or the matching file contents.
  if(reason==='path'){
   try{checkText(file)}catch{file=''}
   if(file.length>200||/[\\\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(file))file='';
  }
  addRestricted(files,{file,reason});
 }
 let bytes=0,resident=0,previewBytes=0,suggestions='',note_count=0;
 const candidates:(Selection&{rank:number})[]=[];
 function skip(file:string,reason:'oversize'|'limit'){
  if(selected||enabled.has(file))fail(reason==='limit'?'已选文件超过 '+maxCount+' 个或 '+capacity.total_mib+' MiB，请调整项目设置':'已选文件超过 '+capacity.file_mib+' MiB，请调整项目设置');
  skipped[reason]++;
  // Anchor individual paths, so a similarly named source in another folder
  // remains available. safeName already excludes wildcards and newlines.
  const line='/'+file.replace(/[\[\]]/g,'\\$&')+'\n';
  if(suggestions.length+line.length<=65536)suggestions+=line;
 }
 function rules(sub:string){
  if(loaded.has(sub))return;
  const directory=path.join(folder,sub);
  ordinary(directory,true);
  for(const name of ruleFiles){
   const file=path.join(directory,name);
   try{
    if(!fs.lstatSync(file,{throwIfNoEntry:false}))continue;
    const st=ordinary(file);
    if(st.size>MiB)fail('忽略文件过大');
    policy.add(sub,name,readRule(readBytes(file,st)));
   }catch{fail('请检查项目忽略文件，须为 1 MiB 以内的普通 UTF-8 文件')}
  }
  loaded.add(sub);
 }
 function add(file:string,sha256?:string){
  const key=file.normalize('NFC').toLowerCase();
  // An explicit refresh only opens newly named files. Do not scan or hash
  // the original binary assets again, even if the host has edited them.
  if(occupied.has(key))return;
  if(names.has(key))fail('项目文件名重复或大小写冲突');
  names.add(key);
  candidates.push({file,sha256,rank:enabled.has(file)||trusted&&note.test(file)?0:source.test(file)?1:isBinaryAsset(file)?3:2});
 }
 function walk(sub:string){
  rules(sub);
  const dir=path.join(folder,sub);
  for(const item of fs.readdirSync(dir,{withFileTypes:true})){
   const {name}=item,file=sub+name;
   const rule=ruleFile(name);
   if(rule&&rule!==name&&!fs.existsSync(path.join(dir,rule)))fail('项目中的忽略文件名请使用小写');
   if(file.includes('\\')){restrict(file,'path');continue}
   if(name==='.agents'&&!includeSkills){skipped.ignored++;continue}
   if(policy.excludes(file,item.isDirectory())){skipped.ignored++;continue}
   try{safeName(file,item.isDirectory())}catch{restrict(file,'path');continue}
   if(item.isDirectory())walk(file+'/');
   else if(item.isFile())add(file);
   else restrict(file,'link');
  }
 }
 if(selected){
  // The explicit path never enumerates siblings. It reads only the named
  // files and exclusion rules along their parent directories.
  for(const item of selected){
   const file=safeName(item.file);
   if(!includeSkills&&file.split('/').includes('.agents'))fail('该工作区没有开启项目技能');
   if(!trusted&&!options.preview&&note.test(file)&&!skill.test(file)&&!enabled.has(file))fail('请先勾选指定的项目说明');
   let sub='';
   rules(sub);
   for(const part of file.split('/').slice(0,-1)){
    if(policy.excludes(sub+part,true))fail('已选文件被项目忽略规则排除');
    sub+=part+'/';
    rules(sub);
   }
   if(policy.excludes(file))fail('已选文件被项目忽略规则排除');
   add(file,item.sha256);
  }
 }else{
  walk('');
  candidates.sort((a,b)=>a.rank-b.rank||(a.file<b.file?-1:a.file>b.file?1:0));
 }
 for(const {file,sha256} of candidates){
  const isNote=note.test(file)&&!skill.test(file),previewOnly=isNote&&!trusted&&!enabled.has(file);
  const filename=path.join(folder,file);
  try{
   const st=ordinary(filename);
   if(isNote&&st.size>32*MiB&&enabled.has(file))fail('单份项目说明超过 32 MiB');
   if(st.size>maxFile||isNote&&st.size>32*MiB){skip(file,'oversize');continue}
   const size=Number(st.size);
   if(previewOnly){
    if(notes.length>=500||previewBytes+size>64*MiB){skipped.limit++;continue}
    previewBytes+=size;
   }else if(files.size+occupied.size>=maxCount||priorBytes+bytes+size>maxBytes){skip(file,'limit');continue}
   if(!isNote&&(size>32*MiB||resident+size>64*MiB)){
    const {item,warning}=streamEntry(file,filename,st);
    if(sha256!==undefined&&item.sha256!==sha256)fail(changed);
    recordInput(files,file,warning);
    files.set(file,item);
    bytes+=size;
    continue;
   }
   if(isNote&&!previewOnly&&previewBytes+size>64*MiB){
    if(!trusted||selected)fail('项目说明总量超过 64 MiB');
    skip(file,'limit');continue;
   }
   const buf=readBytes(filename,st);
   if(sha256!==undefined&&digest(buf)!==sha256)fail(changed);
   const text=textFile(buf);
   if(text===undefined&&(isNote||!isBinaryAsset(file)))throw new BinaryFinding('unsupported');
   if(!previewOnly)recordInput(files,file,text===undefined?checkBinary(buf,file):textWarning(text,file));
   if(isNote&&!previewOnly){previewBytes+=size;note_count++}
   if(isNote&&text!==undefined&&(!trusted||options.preview&&notes.length<500))
    notes.push({file,text:text.slice(0,4096),truncated:text.length>4096});
   if(!previewOnly){files.set(file,buf);bytes+=size;resident+=size}
  }catch(error){
   if(selected||enabled.has(file)){
    if(error instanceof WorkerError)throw error;
    fail('指定的文件不能读取，请检查文件和项目目录');
   }
   restrict(file,error instanceof BinaryFinding?error.kind:
    error instanceof WorkerError&&error.message.includes('链接')?'link':'unreadable');
  }
 }
 if(!selected&&[...enabled].some(file=>!files.has(file)&&!existing?.has(file)))fail('项目说明已变化或被忽略，请重新选择');
 if(identity(folder)!==id)fail(changed);
 return {files,skipped,...(files.copy_report??emptyCopyReport()),notes,note_count,bytes,ignore:suggestions,identity:id};
}
