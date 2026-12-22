import fs from 'node:fs';
import path from 'node:path';
import {onLocationChange} from '../config/paths.js';
import {createHash} from 'node:crypto';
import {onStorageClose,openStore} from '../storage/database.js';
import type {CopyFinding} from './copy-report.js';
import {textWarning} from './copy-report.js';
import {MiB} from '../../shared/project-capacity.js';

// This indexed result is about exact content, never a permission decision.
// A project/file identity cannot authorize a read or bypass ignore checks.
const revision='copy-index:1:';
type Entry={sha:string,warning?:Omit<CopyFinding,'file'>};
const hot=new Map<string,Entry>();
const buffers=new Map<string,{owner:string,data:Buffer,stamp:string,until:number,ready:boolean}>();
let used=0;
type Watch={handle:fs.FSWatcher,until:number,generation:number,changes:Map<string,number>};
const watches=new Map<string,Watch>();
const large=new Map<string,{stamp:string,sha:string,ready:boolean,until:number}>();
let generation=0;
let sweep:NodeJS.Timeout|undefined;
function evict(all=false){
 const now=Date.now();
 for(const [key,item] of large)if(all||item.until<=now)large.delete(key);
 for(const [key,item] of buffers)if(all||item.until<=now){used-=item.data.length;buffers.delete(key)}
 for(const [dir,w] of watches)if(all||w.until<=now){w.handle.close();watches.delete(dir)}
 if(!buffers.size&&!watches.size){clearInterval(sweep);sweep=undefined}
 if(all)hot.clear();
}
onLocationChange(()=>evict(true));
let registered=false;
function scheduleSweep(){sweep??=setInterval(()=>evict(),15000).unref()}
// Windows ctime can be creation time. Only reuse our own immutable bytes
// during a continuous watch of this authorized directory, never a new
// buffer inferred safe from metadata. Missing events force digest checks.
function changeStamp(filename:string){
 const dir=path.dirname(filename),now=Date.now();
 let watch=watches.get(dir);
 if(watch&&watch.until<=now){watch.handle.close();watches.delete(dir);watch=undefined}
 if(!watch){
  if(watches.size>=256)return;
  try{
   const handle=fs.watch(dir,{persistent:false,recursive:false});
   handle.unref();
   const w:Watch={handle,until:now+120000,generation:++generation,changes:new Map()};
   const drop=()=>{if(watches.get(dir)===w)watches.delete(dir);handle.close()};
   handle.on('error',drop);
   handle.on('close',()=>{if(watches.get(dir)===w)watches.delete(dir)});
   handle.on('change',(_event,name)=>{
    if(typeof name!=='string'||!name||name.includes('\ufffd')||w.changes.size>=2048){w.changes.clear();w.generation=++generation}
    else w.changes.set(name.normalize('NFC').toLowerCase(),++generation);
   });
   watches.set(dir,w);watch=w;scheduleSweep();
  }catch{return}
 }
 return String(watch.changes.get(path.basename(filename).normalize('NFC').toLowerCase())??watch.generation);
}
const sha=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex');
export function uploadWarning(data:Buffer,text:string,file:string,mask:boolean){
 const key=sha(revision+'upload:'+Number(mask)+'\0'+file),digest=sha(data);
 let entry=hot.get(key);
 if(entry?.sha!==digest){
  const hit=textWarning(text,file,mask);
  entry={sha:digest,warning:hit&&{reason:hit.reason,line:hit.line,column:hit.column}};
  remember(key,entry);
 }
 return entry.warning&&{file,...entry.warning};
}
// A cold start, an expired watch or an ambiguous event always falls back
// to a complete digest. Reused content still comes from the sealed asset.
export function watchAsset(key:string,filename:string,st:fs.BigIntStats,priorHash?:string){
 if(process.platform!=='win32')return;
 const token=stamp(st,changeStamp(filename));
 if(!token)return;
 const prior=large.get(key);
 if(prior?.ready&&prior.stamp===token&&prior.sha===priorHash&&prior.until>Date.now())return {warm:true};
 large.delete(key);
 // Only a complete read and an unchanged descriptor may arm the watch.
 // A failed scan must never make an older persistent entry reusable.
 return {warm:false,verified(sha:string){
  if(large.size>=10000)large.clear();
  const value={stamp:token,sha,ready:false,until:Date.now()+120000};
  large.set(key,value);
  setImmediate(()=>{value.ready=true}).unref();
 }};
}
export type ScanStats={checked:number,reused:number,read_bytes:number,reused_bytes:number};
export const emptyStats=():ScanStats=>({checked:0,reused:0,read_bytes:0,reused_bytes:0});

function remember(key:string,entry:Entry){
 if(hot.size>=40000)hot.delete(hot.keys().next().value!);
 hot.set(key,entry);
}
function stamp(st:fs.BigIntStats,watched?:string){
 if(!st.ino||st.ctimeNs%1000000000n===0n||process.platform==='win32'&&!watched)return;
 return [st.dev,st.ino,st.birthtimeNs,st.ctimeNs,st.mtimeNs,st.size,watched].join('/');
}

export function projectScan(id:string,workspace:boolean,stats:ScanStats,persist:boolean){
 if(!registered){onStorageClose(()=>evict(true));registered=true}
 const db=persist?openStore():undefined;
 const namespace=revision+Number(workspace)+':'+id;
 const key=revision+(db?.vault.digest(namespace)??namespace);
 // Do not evict the next hit on a sequential scan. A second project can
 // claim half the pool without pushing the first project out on every pass.
 let victims:ReturnType<typeof buffers.entries>|undefined;
 let owned=0,entries=0;
 function admit(size:number){
  if(used+size<=32*MiB&&buffers.size<10000)return true;
  if(!victims){
   evict();
   for(const b of buffers.values())if(b.owner===key){owned+=b.data.length;entries++}
   victims=buffers.entries();
  }
  while(used+size>32*MiB||buffers.size>=10000){
   if(owned+size>16*MiB||entries>=5000)return false;
   const next=victims.next();
   if(next.done)return false;
   const [name,entry]=next.value;
   if(entry.owner===key)continue;
   used-=entry.data.length;
   buffers.delete(name);
  }
  return true;
 }
 // Keep edits local to one encrypted bucket. Hash prefixes are independent
 // of source ordering; a one-file sync need not reseal 10k fingerprints.
 const buckets=new Map<string,Map<string,Entry>>();
 const dirty=new Set<string>();
 const bucket=(id:string)=>key+':'+id.slice(0,2);
 function readIndex(name:string){
  const prior=buckets.get(name);
  if(prior)return prior;
  let index=new Map<string,Entry>();
  try{
   const row=db?.db.prepare('SELECT value FROM meta WHERE key=?').get(name);
   if(row&&db)index=new Map(db.vault.open<[string,Entry][]>(name,row.value));
  }catch{/* A stale or corrupt cache never substitutes for scanning. */}
  buckets.set(name,index);
  return index;
 }
 function content(file:string,st:fs.BigIntStats,read:()=>Buffer,filename?:string){
  const cacheKey=sha(key+'\0'+file);
  const watched=process.platform==='win32'&&filename&&st.size<=BigInt(MiB)?changeStamp(filename):undefined;
  const identity=stamp(st,watched);
  const item=identity&&buffers.get(cacheKey);
  const reuse=!!item&&item.ready&&item.until>Date.now()&&item.stamp===identity;
  const data=reuse?Buffer.from(item.data):read();
  if(reuse)stats.reused_bytes+=data.length;else stats.read_bytes+=data.length;
  const classify=(text:string)=>{
   const digest=sha(data);
   let entry=hot.get(cacheKey);
   if(entry?.sha!==digest&&db)entry=readIndex(bucket(cacheKey)).get(cacheKey);
   if(entry?.sha===digest){
    stats.reused++;
    remember(cacheKey,entry);
   }else{
    stats.checked++;
    const hit=textWarning(text,file);
    entry={sha:digest,warning:hit&&{reason:hit.reason,line:hit.line,column:hit.column}};
    remember(cacheKey,entry);
    if(db){
     const name=bucket(cacheKey),index=readIndex(name);
     index.delete(cacheKey);index.set(cacheKey,entry);
     dirty.add(name);
    }
   }
   if(!reuse&&item&&buffers.delete(cacheKey)){
    used-=item.data.length;
    if(victims){owned-=item.data.length;entries--}
   }
   if(identity&&!entry.warning&&!reuse&&data.length<=MiB&&admit(data.length)){
    if(victims){owned+=data.length;entries++}
    const saved={owner:key,data:Buffer.from(data),stamp:identity,until:Date.now()+120000,ready:!watched};
    buffers.set(cacheKey,saved);scheduleSweep();
    if(watched)setImmediate(()=>{saved.ready=true}).unref();
    used+=data.length;
   }
   return entry.warning&&{file,...entry.warning};
  };
  return {data,classify};
 }
 function flush(){
  if(!db||!dirty.size)return;
  try{
   const rows=[...dirty].flatMap(name=>{
    const index=readIndex(name);
    while(index.size>Math.floor(20000/256))index.delete(index.keys().next().value!);
    return [name,db.vault.seal(name,[...index])];
   });
   const values=Array(dirty.size).fill('(?,?)').join(',');
   db.db.prepare('INSERT OR REPLACE INTO meta(key,value) VALUES '+values).run(...rows);
   db.db.prepare('DELETE FROM meta WHERE key=?').run(key); // legacy single-row index
  }catch{/* Optional acceleration must not interrupt a verified import. */}
 }
 return {content,flush};
}
