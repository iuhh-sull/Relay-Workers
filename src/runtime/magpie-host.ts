import fs from 'node:fs';
import path from 'node:path';
import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {createConnection} from 'node:net';
import {localPath,plain} from '../config/location.js';
import {loopbackEndpoint} from '../config/endpoint.js';

export type Probe='listening'|'closed'|'unknown';
export type Launch=()=>number;
export type MagpieHost={
 probe:(baseURL:string)=>Promise<Probe>,
 prepare:()=>Promise<Launch|'missing'|'unverified'|'unsupported'>,
 alive:(pid:number)=>boolean,
 pause:()=>Promise<void>
};

// A successful TCP connection is sufficient to suppress a second launch.
// No model call, HTTP headers, credentials or user data are sent.
export function probeMagpie(baseURL:string,deskPort?:number):Promise<Probe>{
 const url=new URL(loopbackEndpoint(baseURL)),port=Number(url.port||80);
 if(port===deskPort)return Promise.resolve('unknown');
 return new Promise(resolve=>{
  const socket=createConnection({host:url.hostname==='[::1]'?'::1':'127.0.0.1',port});
  const finish=(state:Probe)=>{socket.destroy();resolve(state)};
  socket.setTimeout(1800,()=>finish('unknown'));
  socket.once('connect',()=>finish('listening'));
  socket.once('error',(error:NodeJS.ErrnoException)=>finish(error.code==='ECONNREFUSED'?'closed':'unknown'));
 });
}

// Magpie also names an unrelated Windows utility. Check the native Go
// executable's build info without executing arbitrary programs for discovery.
// This identifies the product, not the publisher's signature.
export function isMagpieImage(file:string){
 const fd=fs.openSync(file,'r');
 try{
  const read=(at:number,size:number)=>{
   const b=Buffer.alloc(size);
   return b.subarray(0,fs.readSync(fd,b,0,size,at));
  };
  const dos=read(0,64);
  if(dos.length!==64||dos.readUInt16LE(0)!==0x5a4d)return false;
  const offset=dos.readUInt32LE(60),header=read(offset,24);
  if(header.length!==24||header.readUInt32LE(0)!==0x4550)return false;
  const count=header.readUInt16LE(6);
  if(count<1||count>96)return false;
  const sections=read(offset+24+header.readUInt16LE(20),40*count);
  for(let pos=0;pos+40<=sections.length;pos+=40){
   if(sections.toString('latin1',pos,pos+6)!=='.data\0')continue;
   const data=read(sections.readUInt32LE(pos+20),Math.min(sections.readUInt32LE(pos+16),65536));
   const info=data.indexOf('\xff Go buildinf:','latin1');
   if(info>=0&&data.subarray(info+32,info+1024).includes('path\tgithub.com/yetone/magpie\n'))return true;
  }
  return false;
 }finally{fs.closeSync(fd)}
}

const win=path.win32;
const absolute=(v:string)=>localPath(v,'win32')&&win.normalize(v)===v;
export function magpieCandidates(env:NodeJS.ProcessEnv,registered:string){
 const files=[registered];
 for(const root of [env.LOCALAPPDATA,env.ProgramFiles,env.ProgramW6432]){
  if(!root||!absolute(root))continue;
  files.push(win.join(root,'magpie','magpie.exe'),win.join(root,'Programs','magpie','magpie.exe'));
 }
 for(const raw of (env.Path??env.PATH??'').split(';')){
  const dir=raw.trim().replace(/^"|"$/g,'');
  if(absolute(dir))files.push(win.join(dir,'magpie.exe'));
 }
 return [...new Set(files.filter(f=>absolute(f)&&win.basename(f).toLowerCase()==='magpie.exe'))];
}

async function appPath(env:NodeJS.ProcessEnv){
 if(!env.SystemRoot||!absolute(env.SystemRoot))return '';
 const powershell=win.join(env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
 const script="[Console]::OutputEncoding=[Text.Encoding]::UTF8;[Console]::Write([Microsoft.Win32.Registry]::GetValue('HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\magpie.exe','',''))";
 try{
  const {stdout}=await promisify(execFile)(powershell,['-NoLogo','-NoProfile','-NonInteractive','-Command',script],
    {env,windowsHide:true,timeout:2300,maxBuffer:8192,encoding:'utf8'});
  return stdout.trim().replace(/^"|"$/g,'');
 }catch{return ''}
}

// Invoke just the gateway. The app owns its configuration, account choices
// and lifetime. No service, startup item or account is installed or edited.
export async function prepareMagpie(env:NodeJS.ProcessEnv):ReturnType<MagpieHost['prepare']>{
 if(process.platform!=='win32')return 'unsupported';
 let found=false;
 for(const file of magpieCandidates(env,await appPath(env))){
  try{
   const before=plain(file);
   found=true;
   if(!isMagpieImage(file))continue;
   return ()=>{
    const current=plain(file);
    if(before.dev!==current.dev||before.ino!==current.ino||before.mtimeMs!==current.mtimeMs||before.size!==current.size)
     throw Error('Magpie 程序已变化');
    const child=spawn(file,['serve'],{cwd:win.dirname(file),shell:false,env,detached:true,windowsHide:true,stdio:'ignore'});
    child.once('error',()=>{});
    child.unref();
    if(!child.pid)throw Error('Magpie 未能启动');
    return child.pid;
   };
  }catch{/* Ignore unavailable or non-regular candidates. */}
 }
 return found?'unverified':'missing';
}
