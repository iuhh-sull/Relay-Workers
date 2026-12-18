import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {dataRoot} from '../config/paths.js';
import {fail} from '../core/errors.js';
import {transaction,type Store} from '../storage/database.js';
import type {Vault} from '../storage/crypto.js';
import {blockBytes,blocks,contentHash,type Content} from './file-content.js';
import {MiB} from '../../shared/project-capacity.js';

// The authenticated task index binds name, hash and size. Shared data is
// encrypted once and never linked into a writable worktree. References are
// held before publication, including while an independent desk is purging.
const invalid='项目素材快照已变化，请检查保存位置';
const sizeOnDisk=(n:number)=>n+Math.ceil(n/blockBytes)*28;
const ref=(id:string)=>'asset:ref:'+id+':';
const directory=()=>path.join(dataRoot,'assets-v1');
const cachePath=(key:string)=>path.join(directory(),key+'.bin');
const nameFor=(vault:Vault,sha:string,n:number)=>vault.digest('asset:v1:'+sha+':'+n);
const aad=(key:string,pos:number)=>'asset:v1:'+key+':'+pos;

function folder(create=false){
 const root=directory();
 if(create&&!fs.existsSync(root)){
  try{fs.mkdirSync(root,{mode:0o700})}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e}
 }
 if(!fs.lstatSync(root).isDirectory()||path.relative(fs.realpathSync.native(root),root))fail(invalid);
 return root;
}
function check(file:string,n:number){
 const st=fs.lstatSync(file,{throwIfNoEntry:false});
 if(!st)return false;
 if(!st.isFile()||st.nlink!==1||st.size!==sizeOnDisk(n))fail(invalid);
 return true;
}
export function assetData(vault:Vault,sha:string,n:number){
 const key=nameFor(vault,sha,n),file=cachePath(key);
 folder();
 if(!check(file,n))fail(invalid);
 return function*(){
  folder();
  const fd=fs.openSync(file,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW??0)|(fs.constants.O_NONBLOCK??0));
  try{
   const st=fs.fstatSync(fd);
   if(!st.isFile()||st.nlink!==1||st.size!==sizeOnDisk(n))fail(invalid);
   const digest=createHash('sha256');
   for(let offset=0;offset<n;offset+=blockBytes){
    const data=Buffer.allocUnsafe(Math.min(blockBytes,n-offset)+28);
    for(let count=0;count<data.length;){
     const read=fs.readSync(fd,data,count,data.length-count,null);
     if(!read)fail(invalid);
     count+=read;
    }
    const chunk=vault.openBytes(aad(key,offset),data);
    digest.update(chunk);
    yield chunk;
   }
   if(digest.digest('hex')!==sha)fail(invalid);
  }finally{fs.closeSync(fd)}
 };
}

export function storeAsset(id:string,data:Content,vault:Vault,progress:(written:number)=>void){
 const sha=contentHash(data),n=data.length,key=nameFor(vault,sha,n);
 const file=cachePath(key),directory=folder(true);
 const register=(s:Store)=>{
  if(nameFor(s.vault,sha,n)!==key)fail(invalid);
  s.db.prepare('INSERT OR IGNORE INTO meta VALUES(?,?)').run(ref(id)+key,'1');
 };
 if(transaction(s=>{
  if(!check(file,n))return false;
  register(s);
  return true;
 })){
  // A live import may have been edited after the digest scan. Re-check
  // descriptor identity before reusing its authenticated, immutable bytes.
  if(!Buffer.isBuffer(data))data.validate?.();
  return true;
 }
 const disk=fs.statfsSync(directory);
 if(disk.bavail*disk.bsize<sizeOnDisk(n)+64*MiB)fail('素材磁盘空间不足，请调整保存位置');
 const temp=path.join(directory,randomUUID()+'.part');
 try{
  const fd=fs.openSync(temp,'wx',0o600);
  try{
   const digest=createHash('sha256');
   let offset=0;
   for(const b of blocks(data)){
    if(b.length!==Math.min(n-offset,blockBytes))fail(invalid);
    digest.update(b);
    const sealed=vault.sealBytes(aad(key,offset),b);
    for(let i=0;i<sealed.length;){
     const count=fs.writeSync(fd,sealed,i,sealed.length-i);
     if(!count)fail(invalid);
     i+=count;
    }
    offset+=b.length;
    progress(offset);
   }
   if(offset!==n||digest.digest('hex')!==sha)fail('项目文件已变化，请重新导入');
   fs.fsyncSync(fd);
  }finally{fs.closeSync(fd)}
  transaction(s=>{
   if(!check(file,n))fs.renameSync(temp,file);
   register(s);
  });
  return false;
 }finally{fs.rmSync(temp,{force:true})}
}

// Only called after a task is gone. No data file disappears while a
// transaction can roll back to a live task. Interrupted cleanup is retryable.
export function releaseAssets(s:Store,id:string){
 if(s.db.prepare('SELECT 1 FROM tasks WHERE id=?').get(id))return;
 const prefix=ref(id);
 const refs=s.db.prepare('SELECT key FROM meta WHERE key GLOB ?').all(prefix+'*');
 if(!refs.length)return;
 const other=s.db.prepare('SELECT 1 FROM meta WHERE key GLOB ? AND key<>? LIMIT 1');
 for(const row of refs){
  const key=String(row.key).slice(prefix.length);
  if(!/^[a-f0-9]{64}$/.test(key))fail(invalid);
  if(!other.get('asset:ref:*:'+key,row.key)){
   folder();
   fs.rmSync(cachePath(key),{force:true});
  }
  s.db.prepare('DELETE FROM meta WHERE key=?').run(row.key);
 }
}
