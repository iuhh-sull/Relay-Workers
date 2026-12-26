import type {SandboxDriverId,SandboxProbeResult} from './driver.js';

export interface LinuxProbeOptions {
 requireUbuntu?:boolean;
}

export interface LinuxCheckSummary {
 stage:SandboxProbeResult['stage'];
 distro_error:string|undefined;
 missing_tools:string[];
}

// Only run on an explicit environment check after the sandbox failed to
// start. The protocol is a fixed set of names. Never return stderr.
export function buildLinuxProbeScript(options:LinuxProbeOptions={}){
 const requireUbuntu=options.requireUbuntu!==false;
 return [
  'PATH=/usr/bin:/bin',
  'echo relay-check',
  '[ "$(uname -m)" = x86_64 ] || echo architecture',
  '[ "$(id -u)" != 0 ] || echo root_user',
  ...(requireUbuntu?['grep -Eq \'^ID="?ubuntu"?$\' /etc/os-release || echo distro']:[]),
  'for x in bwrap systemd-run systemctl python3; do',
  '  command -v "$x" >/dev/null 2>&1 || echo "$x"',
  'done',
  'if command -v bwrap >/dev/null 2>&1 && ! bwrap --unshare-user --unshare-all --die-with-parent --cap-drop ALL \\',
  '   --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \\',
  '   --chdir / /usr/bin/true >/dev/null 2>&1; then',
  '  if grep -qx 1 /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null; then',
  '    echo restricted_userns',
  '  else',
  '    echo bwrap_probe',
  '  fi',
  'fi',
  'systemctl --user is-active default.target >/dev/null 2>&1 || echo user_service',
  'test -x "$HOME/.local/share/relay-workers-v2/current/usr/bin/python3" || echo image_missing',
  'exit 0'
 ].join('\n');
}

export function parseLinuxCheck(stdout:string,driver:SandboxDriverId='wsl'):LinuxCheckSummary{
 const lines=new Set(stdout.trim().split(/\r?\n/));
 if(!lines.has('relay-check')){
  return driver==='linux-bwrap'
   ?{stage:'bwrap',distro_error:'shell_unavailable',missing_tools:[]}
   :{stage:'wsl',distro_error:'distro_unavailable',missing_tools:[]};
 }
 const missing_tools=['bwrap','systemd-run','systemctl','python3'].filter(x=>lines.has(x));
 const distro_error=['architecture','root_user','distro','restricted_userns','bwrap_probe','user_service','image_missing'].find(x=>lines.has(x));
 const fallbackStage=driver==='linux-bwrap'?'bwrap':'wsl';
 return {
  stage:missing_tools.length?'wsl_components':distro_error==='image_missing'?'image':
   distro_error==='restricted_userns'||distro_error==='bwrap_probe'?'bwrap':distro_error?fallbackStage:'launch',
  distro_error,
  missing_tools
 };
}
