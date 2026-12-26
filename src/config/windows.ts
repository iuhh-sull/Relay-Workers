import path from 'node:path';
import {statSync} from 'node:fs';
import {storageSettings} from './paths.js';
import {execFile,execFileSync} from 'node:child_process';
import {promisify} from 'node:util';
import {fail} from '../core/errors.js';
import {buildLinuxProbeScript,parseLinuxCheck} from '../sandbox/linux-probe.js';
export function powerShell(env=process.env,exists=(f:string)=>statSync(f,{throwIfNoEntry:false})?.isFile()){
 const dirs=(env.Path??env.PATH??'').split(';').map(d=>d.trim().replace(/^"|"$/g,''))
   .filter(s=>/^[A-Za-z]:[\\/]/.test(s));
 const candidates=[...dirs.map(p=>path.win32.join(p,'pwsh.exe')),
  path.win32.join(env.ProgramFiles??'C:\\Program Files','PowerShell','7','pwsh.exe'),
  path.win32.join(env.SystemRoot??'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe')];
 return candidates.find(exists)??fail('找不到 PowerShell，请检查 PATH 或安装 PowerShell 7');
}
export function wslArgs(env=process.env){
 const name=env.RELAY_WSL_DISTRO?.trim()||storageSettings().distro;
 if(!name)return [];
 if(!/^[a-zA-Z0-9][a-zA-Z0-9._ -]{0,126}$/.test(name))fail('RELAY_WSL_DISTRO 发行版名称无效');
 return ['-d',name];
}

// Let the selected distribution resolve automount.root and UNC paths.
export function wslPath(file:string,env:NodeJS.ProcessEnv,run=execFileSync){
 const exe=path.win32.join(env.SystemRoot!,'System32','wsl.exe');
 try{
  const output=run(exe,[...wslArgs(env),'--exec','wslpath','-u',file],
   {env,encoding:'utf8',windowsHide:true,timeout:10000,maxBuffer:16384,stdio:['ignore','pipe','pipe']});
  const result=output.replace(/\r?\n$/,'');
  if(result.startsWith('/')&&!/[\r\n\x00]/.test(result))return result;
 }catch{/* WSL diagnostics are returned separately without stderr. */}
 return fail('发行版无法定位沙箱脚本，请检查保存位置中的 WSL 发行版及 Windows 目录挂载');
}

// Only run on an explicit environment check after the sandbox failed to
// start. The protocol is a fixed set of names. Never return WSL stderr.
const probe=buildLinuxProbeScript({requireUbuntu:true});
export function parseWslCheck(stdout:string){
 return parseLinuxCheck(stdout,'wsl');
}
export async function diagnoseWsl(env:NodeJS.ProcessEnv){
 try{
  const exe=path.win32.join(env.SystemRoot!,'System32','wsl.exe');
  const request=promisify(execFile)(exe,[...wslArgs(env),'--exec','/bin/sh','-c',probe],
   {env,windowsHide:true,timeout:8000,maxBuffer:8192,encoding:'utf8'});
  request.child.stdin?.end();
  const {stdout}=await request;
  return parseWslCheck(stdout);
 }catch{return parseWslCheck('')}
}
export function vaultStamp(name:string){
 if(process.platform!=='win32'||!process.env.LOCALAPPDATA||!/^[A-Z][A-Z0-9_]{2,63}$/.test(name))return;
 try{
  const stat=statSync(path.join(process.env.LOCALAPPDATA,'CodexWorkerVaultV2',name+'.dpapi'),{bigint:true});
  if(stat.isFile())return [stat.mtimeNs,stat.ctimeNs,stat.size,stat.ino].join(':');
 }catch{/* metadata unavailable */}
}
