import path from 'node:path';
import {statSync} from 'node:fs';
import {storageSettings} from './paths.js';
import {execFile,execFileSync} from 'node:child_process';
import {promisify} from 'node:util';
import {fail} from '../core/errors.js';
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
const probe=`PATH=/usr/bin:/bin
echo relay-check
[ "$(uname -m)" = x86_64 ] || echo architecture
[ "$(id -u)" != 0 ] || echo root_user
grep -Eq '^ID="?ubuntu"?$' /etc/os-release || echo distro
for x in bwrap systemd-run systemctl python3; do
  command -v "$x" >/dev/null 2>&1 || echo "$x"
done
if command -v bwrap >/dev/null 2>&1 && ! bwrap --unshare-user --unshare-all --die-with-parent --cap-drop ALL \
   --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
   --chdir / /usr/bin/true >/dev/null 2>&1; then
  if grep -qx 1 /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null; then
    echo restricted_userns
  else
    echo bwrap_probe
  fi
fi
systemctl --user is-active default.target >/dev/null 2>&1 || echo user_service
test -x "$HOME/.local/share/relay-workers-v2/current/usr/bin/python3" || echo image_missing
exit 0`;
export function parseWslCheck(stdout:string){
 const lines=new Set(stdout.trim().split(/\r?\n/));
 if(!lines.has('relay-check'))return {stage:'wsl',distro_error:'distro_unavailable',missing_tools:[]};
 const missing_tools=['bwrap','systemd-run','systemctl','python3'].filter(x=>lines.has(x));
 const distro_error=['architecture','root_user','distro','restricted_userns','bwrap_probe','user_service','image_missing'].find(x=>lines.has(x));
 return {stage:missing_tools.length?'wsl_components':distro_error==='image_missing'?'image':
   distro_error==='restricted_userns'||distro_error==='bwrap_probe'?'bwrap':distro_error?'wsl':'launch',
  distro_error,missing_tools};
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
