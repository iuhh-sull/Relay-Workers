import {allowFiles} from './copy-filter.js';
import {projectScan,emptyStats,watchAsset} from './scan-index.js';
import {gitIgnoreRequiresWalk,probeGitFiles} from './git-scan.js';
import {copyProgress} from './copy-progress.js';
import {store,openStore} from '../storage/database.js';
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
import {BinaryFinding,checkBinary,isBinaryAsset,scanChunks,nativeInput} from './binary-scan.js';

import {MiB,standardCapacity,validCapacity,type ProjectCapacity} from '../../shared/project-capacity.js';
import {blockBytes,contentHash,type Content,type StreamFile} from './file-content.js';
const skill=/(?:^|\/)\.agents\/skills\/[^/]+\/(?:[^/]+\/)*SKILL\.md$/i;
const source=/\.(?:[cm]?[jt]sx?|pyi?|ps1|rs|go|java|kt|c(?:pp|xx|s)?|h(?:pp)?|swift|lua|sh|rb|php|html?|css|vue|svelte|sql|glsl|wgsl|gd|json|toml|ya?ml|md|txt)$/i;
const note=/(?:^|\/)(?:AGENTS\.md|MEMORY\.md|RULES\.md|SKILL\.md|rules\/(?:[^/]+\/)*[^/]+\.md)$/i;
export const isProjectInstruction=(file:string)=>note.test(file);
const digest=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex');
const changed='项目文件已变化，请重新导入';
const unavailable='请选择本机普通项目文件夹，避开盘符根目录、链接及 Relay 安装和数据目录';
type Selection={file:string,sha256?:string};
export type ProjectSourceOptions={
 rulesOnly?:boolean,workspace_cli?:boolean,
 include?:string,rules_sha256?:string,selected?:readonly Selection[],notes?:readonly string[],ignore?:string,expectedIdentity?:string,capacity?:ProjectCapacity,
 excludePrivate?:boolean,additionalTo?:ReadonlyMap<string,Content>,include_skills?:boolean,trust_instructions?:boolean,preview?:boolean,
 lazyMeta?:boolean,baseHashes?:ReadonlyMap<string,Content>,gitFastScan?:boolean
};
type Preview={file:string,text:string,truncated:boolean};

function contains(parent:string,child:string){
 const rel=path.relative(parent,child);
 return !path.isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+path.sep);
}
export function ordinary(file:string,directory=false){
 const st=fs.lstatSync(file,{bigint:true});
 if((directory?!st.isDirectory():!st.isFile()||st.nlink!==1n)||
    path.relative(fs.realpathSync.native(file),file)!=='')fail('项目不能包含链接、目录联接或特殊文件');
 return st;
}
function identity(folder:string){
 const st=ordinary(folder,true);
 return digest([folder,st.dev,st.ino,st.birthtimeNs].join('\0'));
}
export function projectDirectory(value:string){
 if(!localPath(value))fail(unavailable);
 const folder=path.resolve(value);
 const reserved=[root,state,dataRoot,path.join(path.dirname(state),'CodexWorkerVaultV2'),
  path.join(path.dirname(state),'CodexWorkers')];
 if(folder===path.parse(folder).root||reserved.some(d=>contains(folder,d)||contains(d,folder)))fail(unavailable);
 try{return {folder,id:identity(folder)}}catch{fail(unavailable)}
}

// Check the opened descriptor too. Limit reads to the size checked before
// opening, even if another process replaces or grows a file during import.
export function* readChunks(filename:string,st:fs.BigIntStats){
 const flags=fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW??0)|(fs.constants.O_NONBLOCK??0);
 const fd=fs.openSync(filename,flags);
 const verify=(now:fs.BigIntStats)=>{
  if(now.dev!==st.dev||now.ino!==st.ino||now.size!==st.size||now.ctimeNs!==st.ctimeNs||now.mtimeNs!==st.mtimeNs||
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

export function readBytes(filename:string,st:fs.BigIntStats){
 const pieces=[...readChunks(filename,st)];
 return pieces.length===1?pieces[0]:Buffer.concat(pieces);
}

// Inspect a bounded window on both sides of every block boundary. The
// descriptor is validated again when encrypted staging consumes the file.
type Scan={sha256:string,text:boolean,warning?:CopyFinding,identity:string};
function streamEntry(file:string,filename:string,st:fs.BigIntStats,scoped:boolean,workspace:boolean,onBytes:(n:number)=>void,watch:boolean){
 const chunks=()=>readChunks(filename,st);
 const validate=()=>{
  const now=ordinary(filename);
  if(now.ino!==st.ino||now.dev!==st.dev||now.nlink!==1n||now.ctimeNs!==st.ctimeNs||
    now.mtimeNs!==st.mtimeNs||now.size!==st.size)fail(changed);
 };
 // Trust a cache entry only with a stable file ID and nanosecond change
 // metadata. On Windows creation time can stand in for ctime, so verify
 // the digest as well before reusing a prior binary scan.
 const s=scoped&&st.ino!==0n&&st.size>=8*MiB?store():undefined;
 const key=s?'asset:scan:3:'+Number(workspace)+':'+s.vault.digest(filename):'';
 const identity=digest([st.dev,st.ino,st.birthtimeNs,st.ctimeNs,st.mtimeNs,st.size,file].join('\0'));
 const row=s?.db.prepare('SELECT value FROM meta WHERE key=?').get(key);
 let prior:Scan|undefined;
 if(row)try{prior=s!.vault.open<Scan>(key,row.value)}catch{/* rebuild untrusted cache */}
 let scan=prior?.identity===identity?prior:undefined;
 const observed=s&&watch?watchAsset(key,filename,st,scan?.sha256):undefined;
 if(scan&&(process.platform==='win32'&&!observed?.warm||st.ctimeNs%1000000000n===0n)){
  const hash=createHash('sha256');
  let processed=0;
  for(const b of chunks()){hash.update(b);onBytes(processed+=b.length)}
  if(hash.digest('hex')!==scan.sha256)scan=undefined;
 }
 if(!scan){
  const hash=createHash('sha256');
  let processed=0;
  let native=false;
  const {text,warning}=scanChunks(file,chunks(),part=>{
   if(!processed)native=nativeInput(part);
   hash.update(part);onBytes(processed+=part.length);
  },{workspace});
  if(!text&&native&&!warning)scan={sha256:hash.digest('hex'),text,warning:{file,reason:'native'},identity};
  else scan={sha256:hash.digest('hex'),text,warning,identity};
 }
 validate();
 if(s&&scan!==prior)s.db.prepare('INSERT OR REPLACE INTO meta VALUES(?,?)').run(key,s.vault.seal(key,scan));
 observed?.verified?.(scan.sha256);
 const item:StreamFile={length:Number(st.size),sha256:scan.sha256,chunks,text:scan.text,validate};
 return {item,warning:scan.warning};
}

// The caller owns the local grant. No source path, absolute or relative,
// is persisted here. A reusable grant can pin the directory identity.
export function readProjectSource(value:string,options:ProjectSourceOptions={}){
 copyProgress('scan');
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
 let policy=new CopyIgnore(ignore),loaded=new Set<string>(),verifiedDirs=new Set<string>();
 const workspace=options.workspace_cli===true;
 const stats=emptyStats(),scan=projectScan(id,workspace,stats,!options.rulesOnly);
 const includes=allowFiles(options.include);
 let ruleHashes:string[]=[];
 const files:Files=new Map<string,Content>(),notes:Preview[]=[];
 let names=new Set<string>();
 let skipped={ignored:0,oversize:0,limit:0,unsafe:0};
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
 function excluded(file:string,hit?:CopyFinding){
  if(!options.excludePrivate||!hit||!['credentials','identity','private_address'].includes(hit.reason))return false;
  if(selected)fail('指定文件命中隐私规则，请使用脱敏副本');
  restrict(file,hit.reason);
  return true;
 }
 let bytes=0,resident=0,previewBytes=0,suggestions='',note_count=0;
 let candidates:(Selection&{rank:number})[]=[];
 function skip(file:string,reason:'oversize'|'limit'){
  if(selected||enabled.has(file))fail(reason==='limit'?'已选文件超过 '+maxCount+' 个或 '+capacity.total_mib+' MiB，请调整项目设置':'已选文件超过 '+capacity.file_mib+' MiB，请调整项目设置');
  skipped[reason]++;
  // Anchor individual paths, so a similarly named source in another folder
  // remains available. safeName already excludes wildcards and newlines.
  const line='/'+file.replace(/[\[\]]/g,'\\$&')+'\n';
  if(suggestions.length+line.length<=65536)suggestions+=line;
 }
 function rules(sub:string,onGitIgnore?:(text:string)=>void){
  if(loaded.has(sub))return;
  const directory=path.join(folder,sub);
  ordinary(directory,true);
  verifiedDirs.add(sub);
  for(const name of ruleFiles){
   const file=path.join(directory,name);
   try{
    if(!fs.lstatSync(file,{throwIfNoEntry:false}))continue;
    const st=ordinary(file);
    if(st.size>MiB)fail('忽略文件过大');
    const bytes=readBytes(file,st);
    const text=readRule(bytes);
    if(name==='.gitignore')onGitIgnore?.(text);
    ruleHashes.push(JSON.stringify([sub,name,digest(bytes)]));
    policy.add(sub,name,text);
   }catch{fail('请检查项目忽略文件，须为 1 MiB 以内的普通 UTF-8 文件')}
  }
  loaded.add(sub);
 }
 function add(file:string,sha256?:string){
  if(!includes(file)){
   if(selected)fail('文件超出工作区白名单');
   skipped.ignored++;return;
  }
  const key=file.normalize('NFC').toLowerCase();
  // An explicit refresh only opens newly named files. Do not scan or hash
  // the original binary assets again, even if the host has edited them.
  if(occupied.has(key))return;
  if(names.has(key))fail('项目文件名重复或大小写冲突');
  names.add(key);
  candidates.push({file,sha256,rank:enabled.has(file)||trusted&&note.test(file)?0:source.test(file)?1:isBinaryAsset(file)?3:2});
 }
 // Only a physical walk can establish that a new project has no content.
 // Ignored subtrees are opaque: never enter them or assume they are empty.
 let emptyFolder=false;
 function walk(sub:string){
  rules(sub);
  const dir=path.join(folder,sub);
  const entries=fs.readdirSync(dir,{withFileTypes:true});
  if(!sub)emptyFolder=!options.rulesOnly;
  for(const item of entries){
   const {name}=item,file=sub+name;
   const rule=ruleFile(name);
   if(rule&&rule!==name&&!fs.existsSync(path.join(dir,rule)))fail('项目中的忽略文件名请使用小写');
   // Collection can recheck the directory rules without opening project
   // content, including large files or previously excluded material.
   if(options.rulesOnly&&!item.isDirectory())continue;
   if(file.includes('\\')){emptyFolder=false;restrict(file,'path');continue}
   if(name==='.agents'&&!includeSkills){emptyFolder=false;skipped.ignored++;continue}
   if(policy.excludes(file,item.isDirectory())){
    if(!sub&&name==='.git'&&item.isDirectory())ordinary(path.join(folder,name),true);
    else if(!rule||name!==rule||!item.isFile())emptyFolder=false;
    skipped.ignored++;continue;
   }
   if(!item.isDirectory())emptyFolder=false;
   try{safeName(file,item.isDirectory())}catch{emptyFolder=false;restrict(file,'path');continue}
   if(item.isDirectory())walk(file+'/');
   else if(item.isFile())add(file);
   else restrict(file,'link');
  }
 }
 function tryGitWalk(gitPaths:readonly string[]){
  let fallback=false;
  const checkIgnore=(text:string)=>{if(gitIgnoreRequiresWalk(text))fallback=true};
  rules('',checkIgnore);
  if(fallback)return false;

  const dirSet=new Set<string>();
  for(const file of gitPaths){
   let pos=file.indexOf('/');
   while(pos>0){
    dirSet.add(file.slice(0,pos));
    pos=file.indexOf('/',pos+1);
   }
  }
  const dirs=[...dirSet].sort((a,b)=>{
   const da=a.split('/').length,db=b.split('/').length;
   return da-db||(a<b?-1:a>b?1:0);
  });
  const pruned=new Set<string>();
  const isPruned=(rel:string)=>{
   let pos=rel.indexOf('/');
   while(pos>0){
    if(pruned.has(rel.slice(0,pos)))return true;
    pos=rel.indexOf('/',pos+1);
   }
   return false;
  };
  for(const dirRel of dirs){
   if(isPruned(dirRel)){pruned.add(dirRel);continue}
   const leaf=dirRel.slice(dirRel.lastIndexOf('/')+1);
   if(dirRel.includes('\\')){restrict(dirRel,'path');pruned.add(dirRel);continue}
   if(leaf==='.agents'&&!includeSkills){skipped.ignored++;pruned.add(dirRel);continue}
   if(policy.excludes(dirRel,true)){skipped.ignored++;pruned.add(dirRel);continue}
   try{safeName(dirRel,true)}catch{restrict(dirRel,'path');pruned.add(dirRel);continue}
   const fullDir=path.join(folder,dirRel);
   const st=fs.lstatSync(fullDir,{throwIfNoEntry:false});
   if(!st){pruned.add(dirRel);continue}
   if(!st.isDirectory()||st.isSymbolicLink()){restrict(dirRel,'link');pruned.add(dirRel);continue}
   try{ordinary(fullDir,true)}catch{restrict(dirRel,'link');pruned.add(dirRel);continue}
   rules(dirRel+'/',checkIgnore);
   if(fallback)return false;
  }

  for(const file of gitPaths){
   if(isPruned(file))continue;
   const slash=file.lastIndexOf('/');
   const parentSub=slash<0?'':file.slice(0,slash+1);
   const leaf=slash<0?file:file.slice(slash+1);
   const rule=ruleFile(leaf);
   if(rule&&rule!==leaf&&!fs.existsSync(path.join(folder,parentSub,rule)))fail('项目中的忽略文件名请使用小写');
   if(options.rulesOnly)continue;
   if(file.includes('\\')){restrict(file,'path');continue}
   if(leaf==='.agents'&&!includeSkills){skipped.ignored++;continue}
   if(policy.excludes(file,false)){skipped.ignored++;continue}
   try{safeName(file,false)}catch{restrict(file,'path');continue}
   const st=fs.lstatSync(path.join(folder,file),{throwIfNoEntry:false});
   if(!st)continue;
   if(st.isDirectory())return false;
   if(st.isFile()&&!st.isSymbolicLink())add(file);
   else restrict(file,'link');
  }
  return true;
 }
 function resetWalkState(){
  policy=new CopyIgnore(ignore);
  loaded=new Set<string>();
  verifiedDirs=new Set<string>();
  ruleHashes=[];
  names=new Set<string>();
  candidates=[];
  skipped={ignored:0,oversize:0,limit:0,unsafe:0};
  delete files.copy_report;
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
  const gitPaths=probeGitFiles(folder,{enabled:options.gitFastScan});
  let usedGit=false;
  if(gitPaths?.some(file=>!ruleFile(path.basename(file)))){
   usedGit=tryGitWalk(gitPaths);
   if(!usedGit)resetWalkState();
  }
  if(!usedGit)walk('');
  stats.scan_mode=usedGit?'git':'walk';
  candidates.sort((a,b)=>a.rank-b.rank||(a.file<b.file?-1:a.file>b.file?1:0));
 }
 // A repository change must not un-ignore host files for an automatic
 // sync. An explicit file grant already restricts reads to exact names.
 const rules_sha256=digest(JSON.stringify(ruleHashes.sort()));
 if(!selected&&options.rules_sha256&&options.rules_sha256!==rules_sha256)
  fail('目录忽略规则已变化，请重新预览并保存工作区');
 function fileStat(file:string,filename:string){
  if(!selected){
   const slash=file.lastIndexOf('/');
   const parentSub=slash<0?'':file.slice(0,slash+1);
   if(verifiedDirs.has(parentSub)){
    const st=fs.lstatSync(filename,{bigint:true});
    if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1n)fail('项目不能包含链接、目录联接或特殊文件');
    return st;
   }
  }
  return ordinary(filename);
 }
 function makeLazyStream(filename:string,st:fs.BigIntStats,meta:{sha256:string,text:boolean}):StreamFile{
  const chunks=()=>readChunks(filename,st);
  const validate=()=>{
   const now=ordinary(filename);
   if(now.ino!==st.ino||now.dev!==st.dev||now.nlink!==1n||now.ctimeNs!==st.ctimeNs||
     now.mtimeNs!==st.mtimeNs||now.size!==st.size)fail(changed);
  };
  return {length:Number(st.size),sha256:meta.sha256,chunks,text:meta.text,validate};
 }
 for(const {file,sha256} of candidates){
  copyProgress('scan',files.size,bytes,candidates.length);
  const isNote=note.test(file)&&!skill.test(file),previewOnly=isNote&&!trusted&&!enabled.has(file);
  const filename=path.join(folder,file);
  try{
   const st=fileStat(file,filename);
   if(isNote&&st.size>32*MiB&&enabled.has(file))fail('单份项目说明超过 32 MiB');
   if(st.size>maxFile||isNote&&st.size>32*MiB){skip(file,'oversize');continue}
   const size=Number(st.size);
   if(previewOnly){
    if(notes.length>=500||previewBytes+size>64*MiB){skipped.limit++;continue}
    previewBytes+=size;
   }else if(files.size+occupied.size>=maxCount||priorBytes+bytes+size>maxBytes){skip(file,'limit');continue}
   const scoped=!!options.expectedIdentity||!!options.preview&&!!openStore();
   const streamNeeded=!isNote&&(size>32*MiB||resident+size>64*MiB||scoped&&size>=8*MiB&&isBinaryAsset(file));
   if(!isNote&&!selected&&scoped){
    const metaHit=scan.lookupMeta(file,st);
    const baseEntry=options.baseHashes?.get(file);
    const baseMatches=!!metaHit&&!!baseEntry&&baseEntry.length===size&&contentHash(baseEntry)===metaHit.sha256;
    if(metaHit&&(baseMatches||options.lazyMeta||streamNeeded)){
     if(sha256!==undefined&&metaHit.sha256!==sha256)fail(changed);
     const warning=metaHit.warning?{file,...metaHit.warning}:undefined;
     if(excluded(file,warning))continue;
     recordInput(files,file,warning);
     files.set(file,makeLazyStream(filename,st,metaHit));
     stats.reused++;
     stats.reused_bytes+=size;
     bytes+=size;
     continue;
    }
   }
   if(streamNeeded){
    let processed=0;
    const {item,warning}=streamEntry(file,filename,st,scoped,workspace,n=>{
     processed=n;copyProgress('scan',files.size,bytes+n,candidates.length);
    },!selected);
    stats.read_bytes+=processed;
    if(!processed)stats.reused_bytes+=size;
    if(sha256!==undefined&&item.sha256!==sha256)fail(changed);
    if(scoped)scan.saveMeta(file,st,{sha256:item.sha256,text:item.text,
     warning:warning&&{reason:warning.reason,line:warning.line,column:warning.column}});
    if(excluded(file,warning))continue;
    recordInput(files,file,warning);
    files.set(file,item);
    bytes+=size;
    continue;
   }
   if(isNote&&!previewOnly&&previewBytes+size>64*MiB){
    if(!trusted||selected)fail('项目说明总量超过 64 MiB');
    skip(file,'limit');continue;
   }
   const entry=scan.content(file,st,()=>readBytes(filename,st),selected||options.rulesOnly?undefined:filename);
   const buf=entry.data;
   const fileDigest=sha256!==undefined||scoped&&!isNote&&!previewOnly?digest(buf):undefined;
   if(sha256!==undefined&&fileDigest!==sha256)fail(changed);
   const text=textFile(buf);
   if(text===undefined&&(isNote||!workspace&&!isBinaryAsset(file)))throw new BinaryFinding('unsupported');
   if(!previewOnly){
    const finding:CopyFinding|undefined=text===undefined?checkBinary(buf,file,workspace)??
      (nativeInput(buf)?{file,reason:'native'}:undefined):entry.classify(text);
    if(scoped&&!isNote&&fileDigest){
     scan.saveMeta(file,st,{sha256:fileDigest,text:text!==undefined,
      warning:finding&&{reason:finding.reason,line:finding.line,column:finding.column}});
    }
    if(excluded(file,finding))continue;
    recordInput(files,file,finding);
   }
   if(isNote&&!previewOnly){previewBytes+=size;note_count++}
   if(isNote&&text!==undefined&&(!trusted||options.preview&&notes.length<500)){
    const hidden=previewOnly&&entry.classify(text);
    notes.push({file,text:hidden?'':text.slice(0,4096),truncated:text.length>4096});
   }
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
 if(!options.rulesOnly&&!selected&&[...enabled].some(file=>!files.has(file)&&!existing?.has(file)))fail('项目说明已变化或被忽略，请重新选择');
 if(identity(folder)!==id)fail(changed);
 scan.flush();
 copyProgress('scan',files.size,bytes,files.size,bytes,stats.reused_bytes);
 return {files,rules_sha256,skipped,...(files.copy_report??emptyCopyReport()),notes,note_count,bytes,ignore:suggestions,identity:id,stats,
  ...(emptyFolder?{empty_folder:true}:{}),...(options.rulesOnly?{directoryRules:policy}:{})};
}
