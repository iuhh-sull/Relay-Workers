import {createHash,createCipheriv,createDecipheriv,createHmac,randomBytes,randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fail} from '../core/errors.js';

// Only the random data key crosses this pipe, never command line parameters or application data.
export function dpapi(input:Buffer,protect:boolean):Buffer {
 const exe=path.join(process.env.SystemRoot ?? 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
 const script=[
  "$ErrorActionPreference='Stop'",
  'Add-Type -AssemblyName System.Security',
  '$bytes=[Convert]::FromBase64String([Console]::In.ReadToEnd())',
  '$result=[Security.Cryptography.ProtectedData]::'+(protect?'Protect':'Unprotect')+
    '($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)',
  '[Console]::Out.Write([Convert]::ToBase64String($result))'
 ].join(';');
 const result=spawnSync(exe,['-NoLogo','-NonInteractive','-NoProfile','-Command',script],{
  input:input.toString('base64'),encoding:'utf8',windowsHide:true,timeout:10000,maxBuffer:65536,
  env:{SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR}
 });
 if(result.status!==0 || !result.stdout?.trim())fail('DPAPI 数据密钥不可用');
 return Buffer.from(result.stdout.trim(),'base64');
}

export function stageFile(file:string,body:string){
 const temp=file+'.'+randomUUID()+'.tmp';
 const discard=()=>fs.rmSync(temp,{force:true});
 try{fs.writeFileSync(temp,body,{flag:'wx',mode:0o600,flush:true})}
 catch(error){discard();throw error}
 return {publish:()=>fs.renameSync(temp,file),discard};
}
export function atomicFile(file:string,body:string){
 const pending=stageFile(file,body);
 try{pending.publish()}finally{pending.discard()}
}

// Retain only a hash of the on-disk envelope. A cached key must not mask a lost key file.
export function keyFingerprint(root:string){
 const file=path.join(root,'state.key');
 if(!fs.existsSync(file))fail('数据密钥丢失，禁止写入');
 const st=fs.lstatSync(file);
 if(!st.isFile()||st.nlink!==1||st.size>65536||(process.platform!=='win32'&&(st.mode&0o077)))
  fail('数据密钥文件或权限异常');
 return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// Key creation runs under SQLite's initial exclusive writer reservation.
export function localKey(root:string,allowCreate:boolean){
 const file=path.join(root,'state.key');
 const windows=process.platform==='win32';
 const format=windows?'dpapi-v1':'posix-v1';
 if(!fs.existsSync(file)){
  if(!allowCreate)fail('数据密钥丢失，禁止重新生成');
  const key=randomBytes(32);
  const wrapped=windows?dpapi(key,true):key;
  atomicFile(file,format+':'+wrapped.toString('base64'));
  return key;
 }
 const st=fs.lstatSync(file);
 if(!st.isFile()||st.nlink!==1||st.size>65536||(!windows&&(st.mode&0o077)))fail('数据密钥文件或权限异常');
 const encoded=fs.readFileSync(file,'utf8');
 if(!encoded.startsWith(format+':'))fail('数据密钥格式不兼容');
 const raw=Buffer.from(encoded.slice(format.length+1),'base64');
 const key=windows?dpapi(raw,false):raw;
 if(key.length!==32)fail('数据密钥无效');
 return key;
}

export class Vault {
 constructor(private readonly key:Buffer){}
 digest(text:string){return createHmac('sha256',this.key).update(text).digest('hex')}
 sealBytes(label:string,value:Buffer){
  const iv=randomBytes(12);
  const cipher=createCipheriv('aes-256-gcm',this.key,iv);
  cipher.setAAD(Buffer.from('relay-v2:'+label));
  const bytes=cipher.update(value);
  return Buffer.concat([iv,bytes,cipher.final(),cipher.getAuthTag()]);
 }
 openBytes(label:string,data:Buffer){
  try{
   const cipher=createDecipheriv('aes-256-gcm',this.key,data.subarray(0,12));
   cipher.setAAD(Buffer.from('relay-v2:'+label));
   cipher.setAuthTag(data.subarray(-16));
   return Buffer.concat([cipher.update(data.subarray(12,-16)),cipher.final()]);
  }catch{fail('存储数据认证失败，请核对密钥和备份')}
 }
 seal(label:string,value:unknown){
  return this.sealBytes(label,Buffer.from(JSON.stringify(value))).toString('base64');
 }
 open<T>(label:string,body:unknown):T{
  const bytes=this.openBytes(label,Buffer.from(String(body),'base64'));
  try{return JSON.parse(bytes.toString('utf8'))}catch{fail('存储数据认证失败，请核对密钥和备份')}
 }
 destroy(){this.key.fill(0)}
}
