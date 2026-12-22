import {storeAsset,assetData} from './asset-store.js';
import {copyProgress} from './copy-progress.js';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {fail} from '../core/errors.js';
import type {Vault} from '../storage/crypto.js';
import {blockBytes,blocks,contentHash,type Content} from './file-content.js';
import {safeName} from './material.js';
import type {Files} from './bundle.js';
import {maxCapacity,MiB} from '../../shared/project-capacity.js';

const marker=Buffer.from('RWPACK02');
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
const invalid='输入快照已变化';
const overhead=28; // GCM IV and tag per block
type Entry={name:string,length:number,sha256:string,text:boolean,asset?:true};
function writeAll(fd:number,buf:Buffer){
 let offset=0;
 while(offset<buf.length){
  const n=fs.writeSync(fd,buf,offset,buf.length-offset);
  if(!n)fail('副本写入失败，请检查磁盘空间');
  offset+=n;
 }
}
function readAt(fd:number,offset:number,n:number){
 const b=Buffer.allocUnsafe(n);
 for(let i=0;i<n;){
  const read=fs.readSync(fd,b,i,n-i,offset+i);
  if(!read)fail(invalid);
  i+=read;
 }
 return b;
}
function open(file:string){
 const fd=fs.openSync(file,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW??0)|(fs.constants.O_NONBLOCK??0));
 try{
  const st=fs.fstatSync(fd);
  if(!st.isFile()||st.nlink!==1||path.relative(fs.realpathSync.native(file),file))fail(invalid);
  return {fd,size:st.size};
 }catch(e){fs.closeSync(fd);throw e}
}
function visibleText(b:Content){
 if(!Buffer.isBuffer(b))return b.text;
 if(b.includes(0))return false;
 try{new TextDecoder('utf-8',{fatal:true}).decode(b);return true}catch{return false}
}
// Large snapshots have one encrypted index and independently authenticated
// binary blocks in the same file. Publication still uses a single rename.
export function writeSnapshot(file:string,id:string,files:Files,vault:Vault,forcePacked=false,shareAssets=false){
 const label='snapshot:'+id;
 let total=0;
 const bytes=[...files.values()].reduce((sum,v)=>sum+v.length,0);
 copyProgress('snapshot',0,0,files.size,bytes);
 const packed=forcePacked||shareAssets&&[...files.values()].some(b=>b.length>=8*MiB)||[...files.values()].some(b=>!Buffer.isBuffer(b)||(total+=b.length)>64*MiB);
 if(!packed){
  const src=JSON.stringify([...files].map(([f,b])=>[f,b.toString('base64')]));
  fs.writeFileSync(file,JSON.stringify({v:1,body:vault.seal(label,src)}),{flag:'wx',flush:true,mode:0o600});
  copyProgress('snapshot',files.size,bytes,files.size,bytes);
  return hash(src);
 }
 const entries:Entry[]=Array.from(files,([name,b])=>({name,length:b.length,sha256:contentHash(b),text:visibleText(b),...(shareAssets&&b.length>=8*MiB?{asset:true as const}:{})}));
 const staged=hash(JSON.stringify(entries));
 const prefix=label+':v2:'+staged;
 const index=vault.sealBytes(prefix,Buffer.from(JSON.stringify(entries)));
 const header=Buffer.alloc(12);
 marker.copy(header);
 header.writeUInt32LE(index.length,8);
 const disk=fs.statfsSync(path.dirname(file));
 const needed=entries.reduce((sum,e)=>e.asset?sum:sum+e.length+Math.ceil(e.length/blockBytes)*overhead,index.length+12);
 if(disk.bavail*disk.bsize<needed+64*MiB)fail('副本磁盘空间不足，请调整保存位置或副本容量');
 const fd=fs.openSync(file,'wx',0o600);
 try{
  writeAll(fd,header);
  writeAll(fd,index);
  let written=0,reused=0;
  for(const [i,entry] of entries.entries()){
   const progress=(n:number)=>copyProgress('snapshot',i,written+n,files.size,bytes,reused);
   if(entry.asset){
    if(storeAsset(id,files.get(entry.name)!,vault,progress))reused+=entry.length;
    written+=entry.length;
    progress(0);
    continue;
   }
   const digest=createHash('sha256');
   let n=0;
   for(const chunk of blocks(files.get(entry.name)!)){
    if(chunk.length!==Math.min(blockBytes,entry.length-n))fail(invalid);
    digest.update(chunk);
    writeAll(fd,vault.sealBytes(prefix+':'+i+':'+n,chunk));
    n+=chunk.length;progress(n);
   }
   if(n!==entry.length||digest.digest('hex')!==entry.sha256)fail('项目文件已变化，请重新导入');
   written+=n;
  }
  copyProgress('snapshot',files.size,written,files.size,bytes,reused);
  fs.fsyncSync(fd);
 }finally{fs.closeSync(fd)}
 return staged;
}

// In lazy mode a v2 entry exposes only its authenticated metadata until a
// consumer asks for chunks. Legacy snapshots have one envelope for all files.
export type SnapshotOptions={lazy?:boolean,lazyLarge?:boolean,defer?:(name:string)=>boolean};
export function readSnapshot(file:string,id:string,staged:string,vault:Vault,options?:SnapshotOptions):Files{
 const {fd,size}=open(file);
 const label='snapshot:'+id;
 try{
  if(size<12||!readAt(fd,0,8).equals(marker)){
   if(size>160*MiB)fail(invalid);
   const data=fs.readFileSync(fd,'utf8');
   const envelope=JSON.parse(data);
   const src=Array.isArray(envelope)?data:vault.open<string>(label,envelope.body);
   if(hash(src)!==staged)fail(invalid);
   return new Map(JSON.parse(src).map(([f,v]:[string,string])=>[safeName(f),Buffer.from(v,'base64')]));
  }
  const prefix=label+':v2:'+staged;
  const indexBytes=readAt(fd,8,4).readUInt32LE();
  if(indexBytes>24*MiB||indexBytes+12>size)fail(invalid);
  const src=vault.openBytes(prefix,readAt(fd,12,indexBytes)).toString('utf8');
  if(hash(src)!==staged)fail(invalid);
  const entries:Entry[]=JSON.parse(src);
  if(!Array.isArray(entries)||entries.length>maxCapacity.files)fail(invalid);
  const files:Files=new Map();
  let pos=12+indexBytes,resident=0,total=0;
  for(const [i,{name,length,sha256,text,asset}] of entries.entries()){
   if(typeof name!=='string'||files.has(safeName(name))||!Number.isSafeInteger(length)||length<0||
      length>maxCapacity.file_mib*MiB||(total+=length)>maxCapacity.total_mib*MiB||
      typeof sha256!=='string'||!/^[a-f0-9]{64}$/.test(sha256)||typeof text!=='boolean')fail(invalid);
   if(asset){
    if(asset!==true||length<8*MiB)fail(invalid);
    files.set(name,{length,sha256,text,chunks:assetData(vault,sha256,length)});
    continue;
   }
   const offset=pos;
   pos+=length+Math.ceil(length/blockBytes)*overhead;
   function* parts(input:number){
    const digest=createHash('sha256');
    for(let n=0,j=0;n<length;n+=blockBytes,j++){
     const data=readAt(input,offset+n+j*overhead,Math.min(blockBytes,length-n)+overhead);
     const chunk=vault.openBytes(prefix+':'+i+':'+n,data);
     digest.update(chunk);
     yield chunk;
    }
    if(digest.digest('hex')!==sha256)fail(invalid);
   }
   if(!options?.lazy&&!options?.defer?.(name)&&!(options?.lazyLarge&&size>256*MiB)&&length<=32*MiB&&resident+length<=64*MiB){
    files.set(name,Buffer.concat([...parts(fd)]));
    resident+=length;
   }else files.set(name,{length,sha256,text,*chunks(){
    const input=open(file);
    try{if(input.size!==size)fail(invalid);yield* parts(input.fd)}finally{fs.closeSync(input.fd)}
   }});
  }
  if(pos!==size)fail(invalid);
  return files;
 }finally{fs.closeSync(fd)}
}
