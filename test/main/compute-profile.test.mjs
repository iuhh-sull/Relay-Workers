import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {fixture} from '../qa/fixture.mjs'

const start=async t=>{
 const f=await fixture(`
  export {prepareRun} from './src/application/run.ts';
  export {workspace} from './src/permissions/workspaces.ts';
  export {computeProfile,checkDelegation} from './src/config/compute.ts';
  export {allocate,reserveBox,reserveRender,computeUsage} from './src/orchestration/compute.ts';
  export {localSandbox} from './src/application/sandbox.ts';
  export {recordLaunch,markOom,computeWarnings} from './src/runtime/task-resources.ts';
  export {localWorkspace} from './src/application/workspaces.ts';
  export {noLimits,baseline,commandNetwork} from './shared/compute.ts';
 `)
 t.after(f.close)
 const folder=fs.mkdtempSync(path.join(import.meta.dirname,'cpu-test-'))
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
 fs.writeFileSync(path.join(folder,'sample.rs'),'fn main() {}')
 return {api:f.api,folder}
}

test('first execution imports a Linux CLI without enabling network, old and read-only grants keep their scope',async t=>{
 const {api:a,folder}=await start(t)
 if(process.platform==='win32')fs.writeFileSync(path.join(folder,'localtool'),Buffer.from([0x7f,69,76,70,2,1,1,0,0]))
 else fs.copyFileSync('/usr/bin/true',path.join(folder,'localtool'))
 a.localSandbox({op:'save',operation_id:randomUUID(),expected_version:0,memory_gib:11,cpu_percent:325,loopback:false,confirmed:true})
 const first=a.prepareRun({folder,bundle:'fresh',task:'Run localtool'})
 const existing=a.workspace('fresh')
 assert.equal(first.count,2)
 assert.equal(first.auto_start_requested,true)
 assert.equal(existing.compute.workspace_cli,true)
 assert.equal(a.commandNetwork(existing.compute,false,true),'offline')
 assert.equal(a.commandNetwork({...existing.compute,packages:true},false,true),'packages')
 assert.equal(a.commandNetwork(existing.compute,true,true),'loopback')
 const reuse=a.read(a.prepareRun({bundle:'fresh',task:'Use the named image',compute:{image:'dev'}}).job_id)
 assert.equal(reuse.compute.memory_gib,11)
 assert.equal(reuse.compute.cpu_percent,325)
 assert.equal(reuse.compute.workspace_cli,true)
 assert.equal(reuse.compute.image,'dev')
 for(const [bundle,values] of [['manual',{mode:'commands'}],['review',{access:'read'}],['old',{compute:{workspace_cli:false}}]]){
  const q=a.prepareRun({folder,bundle,task:'Review the text file',...values})
  assert.equal(q.count,1)
  assert.ok(!a.workspace(bundle).compute?.workspace_cli)
  assert.throws(()=>a.prepareRun({bundle,task:'Run tools',compute:{workspace_cli:true}}),/CLI/)
 }
})

test('ABI 3 offline receipt preserves local commands and refuses unknown or wider grants',async t=>{
 const {api:a}=await start(t)
 const requested=a.computeProfile({workspace_cli:true,packages:true})
 const r={id:randomUUID(),compute:requested}
 const info={image:'default',image_revision:'image.offline',workspace_cli:true,packages_enabled:false,
  packages_reason:'landlock',loopback:false,loopback_requested:false,landlock_abi:3,command_isolation:true,
  cpu_percent:200,memory_gib:2,disk_mib:0}
 a.recordLaunch(r,info,requested)
 assert.equal(r.compute.packages,true)
 assert.equal(r.context.appliedCompute.packages,false)
 assert.equal(r.context.appliedCompute.packages_reason,'landlock')
 assert.equal(r.context.appliedCompute.workspace_cli,true)
 for(const changed of [{loopback:true},{landlock_abi:4},{command_isolation:false},{packages_reason:null},{loopback_requested:true}])
  assert.throws(()=>a.recordLaunch(r,{...info,...changed},requested),/软件源/)
 assert.throws(()=>a.recordLaunch(r,{...info,gpu_access:true},requested),/超出/)
})

test('worker_run applies a workspace preset once. Reuse cannot expand delegation or package domains',async t=>{
 const {api:a,folder}=await start(t)
 const input={folder,task:'Check work',preset:'all_allow',operation_id:'same-call',
  compute:{memory_gib:37,cpu_percent:350,gpu:'off',vram_mib:6000,package_hosts:['pypi.org','files.pythonhosted.org'],agents:{max_threads:2}}}
 const first=a.prepareRun(input)
 const job=a.read(first.job_id),w=a.workspace(job.job.bundle)
 assert.equal(first.auto_start_requested,true)
 assert.equal(a.prepareRun(input).job_id,first.job_id)
 assert.equal(job.job.persistent,true)
 assert.equal(job.job.network,'public-search')
 assert.equal(w.access,'exec')
 assert.equal(job.compute.cpu_percent,350)
 assert.equal(job.compute.cpu_auto,undefined)
 assert.equal(job.compute.memory_gib,37)
 assert.equal(job.compute.gpu_access,true)
 assert.equal(job.compute.vram_mib,6000)
 assert.equal(job.compute.workspace_cli,true)
 assert.equal(job.compute.packages,true)
 assert.deepEqual(job.compute.agents,{max_threads:2,max_depth:1,concurrency:3})
 const follow={task:'Run checks',bundle:w.bundle}
 for(const [compute,reason] of [
  [{agents:{max_threads:3}},/子代理/],[{vram_mib:0},/显存/],
  [{package_hosts:['registry.npmjs.org']},/软件源/],[{agents:{max_depth:3}},/子代理/]
 ])assert.throws(()=>a.prepareRun({...follow,compute}),reason)
 const narrower=a.read(a.prepareRun({...follow,compute:{agents:{max_threads:0},package_hosts:['pypi.org']}}).job_id)
 assert.equal(narrower.compute.agents.concurrency,1)
 assert.deepEqual(narrower.compute.package_hosts,['pypi.org'])
 const review=a.read(a.prepareRun({...follow,preset:'review'}).job_id)
 assert.equal(review.job.file_access,'read')
 assert.equal(review.compute.workspace_cli,false)
 assert.equal(review.compute.packages,false)
 assert.equal(review.compute.gpu_access,false)
})

test('global reservations, per-unit CPU, VRAM and admission, immutable launch revision and bounded OOM resume',async t=>{
 const {api:a}=await start(t)
 const limits={memory_gib:64,cpu_percent:800,vram_mib:12000,disk_mib:40000}
 const cpu={used:{...a.noLimits,cpu_percent:570},limits,logical_cpus:16}
 const profile=a.computeProfile({memory_gib:32,cpu_auto:true,workspace_cli:true,gpu_access:true,vram_mib:7000,disk_mib:2000})
 const {claim}=a.allocate(profile,100,'sandbox',cpu)
 assert.equal(claim.cpu_percent,230)
 assert.equal(claim.vram_mib,7000)
 assert.throws(()=>a.allocate(profile,2100*1048576,'sandbox',cpu),/磁盘预算/)
 assert.throws(()=>a.allocate(a.computeProfile({cpu_percent:0}),0,'sandbox',cpu),/总配额/)
 a.localSandbox({op:'save',operation_id:randomUUID(),expected_version:0,memory_gib:16,loopback:false,limits,confirmed:true})
 const r={id:randomUUID(),compute:profile,status:'interrupted',context:{workPoint:{at:1,sha256:'a'.repeat(64)}}}
 const release=a.reserveBox(r,'first',10)
 try{
  assert.equal(a.computeUsage().used.memory_gib,32)
  assert.throws(()=>a.reserveBox(r,'second',10),/显存|CPU/)
  const info={workspace_cli:true,memory_gib:32,cpu_percent:release.effective.cpu_percent,disk_mib:2000,
   image:'default',image_revision:'image.001',gpu_access:false,gpu_reason:'driver',
   available:['python3','codex','python3','g++','../bad']}
  a.recordLaunch(r,info,release.effective)
  assert.equal(r.compute.revision,'image.001')
  assert.equal(r.context.appliedCompute.gpu_access,false)
  assert.deepEqual(r.context.appliedCompute.image_commands,['codex','g++','python3'])
  assert.throws(()=>a.recordLaunch(r,{...info,image_revision:'image.002'},release.effective),/镜像/)
  assert.equal(a.markOom(r,true),true)
  assert.equal(a.markOom(r,true),false)
  assert.equal(a.markOom({...r,context:{workPoint:r.context.workPoint}},false),false)
 }finally{release();release()}
 assert.deepEqual(a.computeUsage().used,a.noLimits)
 const both={id:randomUUID(),compute:a.computeProfile({gpu_access:true,gpu:'auto',cpu_percent:180})}
 const shell=a.reserveBox(both,'cli',1)
 try{
  assert.equal(shell.effective.vram_mib,6000)
  const render=a.reserveRender(both,'frame',1)
  try{
   assert.equal(render.effective.vram_mib,6000)
   assert.equal(a.computeUsage().used.vram_mib,limits.vram_mib)
  }finally{render()}
 }finally{shell()}
 assert.deepEqual(a.computeUsage().used,a.noLimits)
})

test('workspace preview locks only ticked file hashes across launches and catches a changed selection',async t=>{
 const {api:a,folder}=await start(t)
 const file=path.join(folder,'sample.rs')
 fs.writeFileSync(path.join(folder,'discard.rs'),'discard')
 const opts={folder,include:'*.rs',ignore:'discard.rs',mode:'auto'}
 const preview=a.localWorkspace({op:'preview',...opts})
 assert.equal(preview.manifest.length,1)
 const config={op:'save',...opts,bundle:'locked',access:'exec',lock_manifest:true,preview_sha256:preview.preview_sha256,
  provider:'demo',destination:a.localWorkspace({op:'list'}).sites[0].destination,file_scope:['sample.rs'],
  assistant_id:'default',operation_id:randomUUID(),expected_version:0}
 fs.writeFileSync(file,'changed')
 assert.throws(()=>a.localWorkspace(config),/预览/)
 fs.writeFileSync(file,'fn main() {}')
 const receipt=a.localWorkspace(config)
 assert.equal(receipt.manifest_sha256,preview.preview_sha256)
 fs.writeFileSync(file,'other')
 assert.throws(()=>a.prepareRun({task:'Read',bundle:'locked'}),/锁定/)
})

test('computeWarnings surfaces GPU and packages fallback only when requested capability is downgraded',async t=>{
 const {api:a}=await start(t)
 const both=a.computeProfile({gpu_access:true,packages:true,workspace_cli:true})
 const r={id:randomUUID(),compute:both,context:{appliedCompute:{gpu_access:false,gpu_reason:'probe',packages:false,packages_reason:'landlock'}}}
 assert.deepEqual(a.computeWarnings(r),[
  {code:'gpu_fallback',requested:true,applied:false,reason:'probe'},
  {code:'packages_fallback',requested:true,applied:false,reason:'landlock'}
 ])
 const ok={id:randomUUID(),compute:both,context:{appliedCompute:{gpu_access:true,packages:true}}}
 assert.equal(a.computeWarnings(ok),undefined)
 const none={id:randomUUID(),compute:a.computeProfile({workspace_cli:true}),context:{appliedCompute:{gpu_access:false,packages:false}}}
 assert.equal(a.computeWarnings(none),undefined)
})
