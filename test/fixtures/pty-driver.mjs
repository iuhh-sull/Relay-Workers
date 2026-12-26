import {spawn} from 'node:child_process';
import path from 'node:path';

// Test-only: run the rewritten bridge in its synthetic workspace, with only
// the fixture's environment. Never inherit the host profile or credentials.
export function ptyDriver({work,env}){
 const python=process.platform==='win32'?'python':'/usr/bin/python3';
 const script=path.join(env.TMPDIR,'bridge.py');
 const capabilities={available:true,mountIsolation:false,networkIsolation:false,commandIsolation:false,
  cgroupLimits:false,gpuPassthrough:false,helperScripts:false};
 return {
  id:'mock',capabilities,unavailableMessage:'offline PTY fixture unavailable',
  supported:()=>true,resolveGuestPath:file=>file,
  probe:async()=>({driver:'mock',ok:false,stage:'launch',capabilities,missing_tools:[]}),
  launch({profile,loopback}){
   const vars={...env,RELAY_MEMORY_GIB:String(profile.memory_gib),RELAY_PRIVATE_LOOPBACK:loopback?'1':'0'};
   // recordLaunch compares the reserved profile even without workspace_cli.
   vars.RELAY_IMAGE_REVISION=profile.revision??'image.fixture';
   vars.RELAY_IMAGE_NAME=profile.image??'default';
   vars.RELAY_CPU_PERCENT=String(profile.cpu_percent??200);
   vars.RELAY_DISK_MIB=String(profile.disk_mib??0);
   if(profile.workspace_cli)vars.RELAY_WORKSPACE_CLI='1';
   const child=spawn(python,['-I','-B',script],{cwd:work,env:vars,stdio:'pipe',windowsHide:true});
   // EOF lets bridge.py run its finally block and reap the foreground CLI.
   return {child,stop(){if(child.stdin.writable)child.stdin.end()}};
  }
 };
}
