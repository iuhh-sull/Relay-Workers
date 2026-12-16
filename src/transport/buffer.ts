import {createCipheriv,createDecipheriv,randomBytes,randomUUID,type CipherGCM} from 'node:crypto';
import {closeSync,mkdirSync,openSync,readSync,unlinkSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {dataRoot,requireCurrentLocation} from '../config/paths.js';
import {fail} from '../policy.js';

// Stage canonical SSE frames. Only ciphertext is written to disk and its ephemeral key
// never leaves this attempt. Materialize the string once, after protocol validation.
export class FrameBuffer{
 private chunks:string[]=[];
 private total=0;
 private pending=0;
 private spill?:{fd:number,file:string,key:Buffer,iv:Buffer,cipher:CipherGCM};
 private flush(){
  const file=this.spill!;
  writeFileSync(file.fd,file.cipher.update(this.chunks.join(''),'utf8'));
  this.chunks=[];this.pending=0
 }
 append(s:string){
  const n=Buffer.byteLength(s);
  if((this.total+=n)>16*1024*1024)fail('终端响应超过缓冲限制');
  this.chunks.push(s);this.pending+=n;
  if(!this.spill&&this.total>1024*1024){
   const key=randomBytes(32),iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,iv);
   requireCurrentLocation();
   mkdirSync(dataRoot,{recursive:true,mode:0o700});
   const file=path.join(dataRoot,'response-'+randomUUID()+'.tmp');
   this.spill={key,iv,cipher,file,fd:openSync(file,'wx+',0o600)}
  }
  if(this.spill&&this.pending>=65536)this.flush()
 }
 text(){
  if(!this.spill)return this.chunks.join('');
  const {fd,key,iv,cipher}=this.spill;
  this.flush();
  writeFileSync(fd,cipher.final());
  const decipher=createDecipheriv('aes-256-gcm',key,iv);
  decipher.setAuthTag(cipher.getAuthTag());
  const data=Buffer.alloc(this.total);
  for(let offset=0;offset<this.total;){
   const n=readSync(fd,data,offset,this.total-offset,offset);
   if(!n)fail('暂存响应不完整');
   offset+=n
  }
  const plain=decipher.update(data);
  decipher.final();
  return plain.toString('utf8')
 }
 close(){
  if(this.spill){
   const {fd,key,file}=this.spill;
   key.fill(0);
   try{closeSync(fd)}finally{unlinkSync(file)}
  }
 }
}
