import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {fixture} from '../qa/fixture.mjs';

function fakeChild(onWrite){
 const child=new EventEmitter();
 const stdin=new PassThrough();
 const stdout=new PassThrough();
 const stderr=new PassThrough();
 stdin.setEncoding('utf8');
 stdin.on('data',chunk=>onWrite?.(chunk,{child,stdout,stderr}));
 child.stdin=stdin;
 child.stdout=stdout;
 child.stderr=stderr;
 child.killed=false;
 child.kill=()=>{child.killed=true;return true};
 return child;
}

test('SandboxDriver: MockSandboxDriver 覆盖 Box RPC、OOM、storage_full 与 inspectBox 完整链路',async t=>{
 const f=await fixture(`
  export {Box,inspectBox,BridgeError} from './src/box.ts';
  export {setSandboxDriverForTest,resolveSandboxDriver,activeSandboxDriver} from './src/sandbox/registry.ts';
 `);
 t.after(()=>{f.api.setSandboxDriverForTest(undefined);f.close()});
 const {Box,inspectBox,BridgeError,setSandboxDriverForTest}=f.api;

 let stopCount=0;
 let lastSpec;
 const mockDriver={
  id:'mock',
  capabilities:{available:true,mountIsolation:true,networkIsolation:true,commandIsolation:true,cgroupLimits:true,gpuPassthrough:false,helperScripts:false},
  unavailableMessage:'mock unavailable',
  supported:()=>true,
  resolveGuestPath:p=>p,
  probe:async()=>({driver:'mock',ok:false,stage:'bwrap',capabilities:{available:true,mountIsolation:true,networkIsolation:true,commandIsolation:true,cgroupLimits:true,gpuPassthrough:false,helperScripts:false},distro_error:'bwrap_probe',missing_tools:[],retry_hint:'mock hint'}),
  launch:(spec)=>{
   lastSpec=spec;
   let buf='';
   const child=fakeChild((chunk,{stdout,stderr})=>{
    buf+=chunk;
    let idx;
    while((idx=buf.indexOf('\n'))!==-1){
     const line=buf.slice(0,idx);buf=buf.slice(idx+1);
     const req=JSON.parse(line);
     if(req.op==='info'){
      stdout.write(JSON.stringify({rpc_id:req.rpc_id,loopback_only:true,clean:true,available:['codex','codex-code-mode-host','python3'],control_check:true,command_isolation:true,landlock_abi:7,sync_delta:1,sync_ranges:1,sync_sparse:1})+'\n');
     }else if(req.op==='oom'){
      stderr.write('Finished with result: oom-kill.\n');
      child.emit('close',137);
     }else if(req.op==='full'){
      stderr.write('relay-workspace-full\n');
      child.emit('close',1);
     }else{
      stdout.write(JSON.stringify({rpc_id:req.rpc_id,echo:req.op})+'\n');
     }
    }
   });
   child.stdin.on('finish',()=>child.emit('close',0));
   return {child,stop:()=>{stopCount++;child.kill();child.emit('close',0)}};
  }
 };

 // 1. inspectBox ready
 const inspected=await inspectBox(mockDriver);
 assert.equal(inspected.ok,true);
 assert.equal(inspected.stage,'ready');
 assert.equal(inspected.driver,'mock');
 assert.equal(inspected.capabilities.mountIsolation,true);
 assert.equal(inspected.landlock_abi,7);
 assert.ok(lastSpec.scriptPath.endsWith('launch.sh'));

 // 2. Box RPC + OOM + storage_full + idempotent stop
 const box=new Box(30,undefined,0,undefined,mockDriver);
 const info=await box.info(true,true);
 assert.equal(info.command_isolation,true);
 assert.equal(box.syncDelta,true);
 assert.equal(box.syncRanges,true);
 assert.equal(box.syncSparse,true);
 assert.deepEqual(await box.ask({op:'ping'}),{echo:'ping'});
 box.stop();
 box.stop();
 assert.equal(stopCount,1);

 const oomBox=new Box(30,undefined,0,undefined,mockDriver);
 await assert.rejects(()=>oomBox.ask({op:'oom'}),e=>e instanceof BridgeError&&e.code==='sandbox_oom');

 const fullBox=new Box(30,undefined,0,undefined,mockDriver);
 await assert.rejects(()=>fullBox.ask({op:'full'}),e=>e instanceof BridgeError&&e.code==='storage_full');

 // 3. inspectBox failure falls back to driver.probe()
 const failingDriver={...mockDriver,launch:()=>{throw new Error('boom')}};
 const failed=await inspectBox(failingDriver);
 assert.equal(failed.ok,false);
 assert.equal(failed.driver,'mock');
 assert.equal(failed.stage,'bwrap');
 assert.equal(failed.distro_error,'bwrap_probe');

 // 4. activeSandboxDriver test override
 setSandboxDriverForTest(mockDriver);
 assert.equal(f.api.activeSandboxDriver().id,'mock');
});

test('SandboxDriver: WslSandboxDriver、LinuxBwrapDriver、DarwinUnsupportedDriver、safeEnv、doctor 与 environmentReport 契约',async t=>{
 const f=await fixture(`
  export {WslSandboxDriver} from './src/sandbox/wsl-driver.ts';
  export {LinuxBwrapDriver} from './src/sandbox/linux-bwrap-driver.ts';
  export {DarwinUnsupportedDriver,UnsupportedSandboxDriver} from './src/sandbox/unsupported-driver.ts';
  export {resolveSandboxDriver} from './src/sandbox/registry.ts';
  export {buildLinuxProbeScript,parseLinuxCheck} from './src/sandbox/linux-probe.ts';
  export {safeEnv} from './src/gateway.ts';
  export {doctorReport} from './src/application/doctor.ts';
  export {environmentReport} from './src/application/environment.ts';
 `);
 t.after(f.close);
 const {WslSandboxDriver,LinuxBwrapDriver,DarwinUnsupportedDriver,UnsupportedSandboxDriver,resolveSandboxDriver,buildLinuxProbeScript,parseLinuxCheck,safeEnv,doctorReport,environmentReport}=f.api;

 const sampleProfile={memory_gib:4,cpu_percent:200,image:'base',revision:'r1',disk_mib:4096,gpu_access:false,workspace_cli:true,packages:false,vram_mib:0};

 // 1. WslSandboxDriver args & stop
 const wslCalls=[];
 const wslStops=[];
 const wsl=new WslSandboxDriver({
  platform:'win32',
  wslArgs:()=>['-d','Ubuntu-24.04'],
  wslPath:p=>'/mnt/d/'+p.replace(/^[A-Za-z]:\\/,'').replaceAll('\\','/'),
  spawn:(cmd,args)=>{wslCalls.push({cmd,args});return fakeChild()},
  spawnDetached:(cmd,args)=>{wslStops.push({cmd,args});return {on(){},unref(){}}},
  diagnoseWsl:async()=>({stage:'image',distro_error:'image_missing',missing_tools:[]})
 });
 assert.equal(wsl.supported({SystemRoot:'C:\\Windows'}),true);
 assert.equal(wsl.supported({}),false);
 const wslHandle=wsl.launch({id:'job-1',seconds:90,diskBytes:1024,loopback:true,profile:sampleProfile,scriptPath:'D:\\app\\sandbox\\launch.sh',env:{SystemRoot:'C:\\Windows'}});
 assert.equal(wslCalls[0].cmd,'C:\\Windows\\System32\\wsl.exe');
 assert.deepEqual(wslCalls[0].args,['-d','Ubuntu-24.04','--exec','/bin/bash','/mnt/d/app/sandbox/launch.sh','job-1','90','run','4','1','1024','200','base','r1','4096','0','1','0','0']);
 wslHandle.stop();
 wslHandle.stop();
 assert.equal(wslStops.length,1);
 assert.deepEqual(wslStops[0].args.at(-1),'stop');
 const wslProbe=await wsl.probe({SystemRoot:'C:\\Windows'});
 assert.equal(wslProbe.driver,'wsl');
 assert.equal(wslProbe.stage,'image');
 assert.equal(wslProbe.distro_error,'image_missing');

 // 2. LinuxBwrapDriver path validation, launch args, probe (non-Ubuntu OK)
 const linuxCalls=[];
 const linuxStops=[];
 const linux=new LinuxBwrapDriver({
  platform:'linux',
  spawn:(cmd,args)=>{linuxCalls.push({cmd,args});return fakeChild()},
  spawnDetached:(cmd,args)=>{linuxStops.push({cmd,args});return {on(){},unref(){}}},
  runProbe:async(_sh,script)=>{
   assert.doesNotMatch(script,/ID="\?ubuntu"\?/);
   return 'relay-check\nrestricted_userns\n';
  }
 });
 assert.equal(linux.supported(),true);
 assert.equal(linux.capabilities.gpuPassthrough,false);
 assert.throws(()=>linux.resolveGuestPath('relative/launch.sh'),/无效/);
 assert.throws(()=>linux.resolveGuestPath('/opt/a\nb/launch.sh'),/无效/);
 const linuxHandle=linux.launch({id:'job-2',seconds:120,diskBytes:0,loopback:false,profile:sampleProfile,scriptPath:'/opt/relay/sandbox/launch.sh',env:{HOME:'/home/u'}});
 assert.equal(linuxCalls[0].cmd,'/bin/bash');
 assert.deepEqual(linuxCalls[0].args,['/opt/relay/sandbox/launch.sh','job-2','120','run','4','0','0','200','base','r1','4096','0','1','0','0']);
 linuxHandle.stop();
 assert.equal(linuxStops.length,1);
 assert.deepEqual(linuxStops[0].args,['/opt/relay/sandbox/launch.sh','job-2','120','stop']);
 const linuxProbe=await linux.probe({HOME:'/home/u'});
 assert.equal(linuxProbe.driver,'linux-bwrap');
 assert.equal(linuxProbe.stage,'bwrap');
 assert.equal(linuxProbe.distro_error,'restricted_userns');
 assert.equal(parseLinuxCheck('bad','linux-bwrap').distro_error,'shell_unavailable');
 assert.match(buildLinuxProbeScript({requireUbuntu:true}),/ubuntu/);

 // 3. DarwinUnsupportedDriver & UnsupportedSandboxDriver fail-closed
 const darwin=new DarwinUnsupportedDriver(p=>p==='/opt/homebrew/bin/limactl'||p==='/usr/bin/sandbox-exec');
 assert.equal(darwin.supported(),false);
 assert.throws(()=>darwin.launch({id:'x',seconds:60,diskBytes:0,loopback:false,profile:sampleProfile,scriptPath:'/a',env:{}}),/macOS/);
 const darwinProbe=await darwin.probe({PATH:'/usr/bin'});
 assert.equal(darwinProbe.driver,'darwin-unsupported');
 assert.equal(darwinProbe.stage,'platform');
 assert.equal(darwinProbe.distro_error,'macos_vm_required');
 assert.deepEqual(darwinProbe.details,{limactl:true,apple_container:false,sandbox_exec_deprecated:true});

 const other=new UnsupportedSandboxDriver();
 assert.equal(other.supported(),false);
 assert.equal((await other.probe()).distro_error,'platform_unsupported');
 assert.equal(resolveSandboxDriver('win32').id,'wsl');
 assert.equal(resolveSandboxDriver('linux').id,'linux-bwrap');
 assert.equal(resolveSandboxDriver('darwin').id,'darwin-unsupported');
 assert.equal(resolveSandboxDriver('freebsd').id,'unsupported');

 // 4. safeEnv POSIX allowlist strips secrets & keeps systemd user vars
 const linuxEnv=safeEnv({HOME:'/home/a',XDG_RUNTIME_DIR:'/run/user/1000',DBUS_SESSION_BUS_ADDRESS:'unix:path=/run/user/1000/bus',OPENAI_API_KEY:'sk-secret',AWS_SECRET_ACCESS_KEY:'nope'},'linux');
 assert.equal(linuxEnv.HOME,'/home/a');
 assert.equal(linuxEnv.XDG_RUNTIME_DIR,'/run/user/1000');
 assert.equal(linuxEnv.DBUS_SESSION_BUS_ADDRESS,'unix:path=/run/user/1000/bus');
 assert.equal(linuxEnv.OPENAI_API_KEY,undefined);
 assert.equal(linuxEnv.AWS_SECRET_ACCESS_KEY,undefined);

 // 5. environmentReport supports linux and flags darwin as platform
 const readyInfo={ok:true,clean:true,loopback_only:true,available:['codex','codex-code-mode-host','python3'],control_check:true,command_isolation:true,stage:'ready',landlock_abi:7};
 const linEnvRep=environmentReport(readyInfo,'linux',false);
 assert.equal(linEnvRep.reason,'ready');
 assert.equal(linEnvRep.driver,'linux-bwrap');
 const macEnvRep=environmentReport(undefined,'darwin',false);
 assert.equal(macEnvRep.reason,'platform');
 assert.equal(macEnvRep.driver,'darwin-unsupported');

 // 6. doctorReport exposes sandbox_driver and capabilities
 const doc=await doctorReport({sandbox:false});
 assert.equal(typeof doc.runtime.sandbox_driver,'string');
 assert.equal(doc.sandbox.driver,doc.runtime.sandbox_driver);
 assert.equal(typeof doc.sandbox.capabilities.mountIsolation,'boolean');
});
