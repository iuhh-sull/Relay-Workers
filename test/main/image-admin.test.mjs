import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {test} from 'node:test'
import {fixture} from '../qa/fixture.mjs'

const pin='six==1.17.0 --hash=sha256:'+'a'.repeat(64)
const base={name:'default',cli:'0.177.3',revision:'image.base',packages:[],installed_packages:['python3','nodejs'],package_managers:false,wheels:[],pypi:[]}
const studio={...base,name:'studio',revision:'image.studio',previous:'image.older',installed_packages:['python3','jq','ffmpeg'],
 packages:['ffmpeg','blender-official'],wheels:['trimesh'],pypi:[pin],package_managers:true,blender:'5.3.1'}
const catalog={available:true,versions:['0.177.3','0.177.4'],recommended_cli:'0.177.4',recommended_blender:'5.3.1',
 wheels:{trimesh:'4.7.4'},items:[base,studio],cache_bytes:0,cached_wheels:[],cached_cli:[],cached_blender:[]}
const applied=q=>{
 const revision=q.op==='rollback'?studio.previous:'image.new'
 return {...catalog,applied_revision:revision,items:[{...studio,name:q.name,source_revision:q.from_revision,revision}]}
}
async function setup(t){
 const f=await fixture(`
  export {imageAdminRequest,createImageAdmin} from './src/application/image-admin.ts';
  export {imageRequest} from './src/application/images.ts';
  export {toolPlan,prepareTools,toolsPresent} from './src/runtime/project-tools.ts';
 `)
 t.after(()=>f.close())
 return f.api
}
test('工具准备遵守旧授权、软件源和版本锁，只将固定工具名交给构建器',async t=>{
 const a=await setup(t)
 const profile={image:'default',prepare_tools:true,packages:true,workspace_cli:true}
 const info={image:'default',image_revision:base.revision,packages_enabled:true,workspace_cli:true,available:['node','python3']}
 const files=new Map([['web/package-lock.json',Buffer.from('synthetic-lock')]])
 for(const override of [{revision:base.revision},{prepare_tools:undefined},{packages:false},{package_hosts:['example.org']}]){
  assert.equal(a.toolPlan({...profile,...override},info,files),undefined)
 }
 assert.equal(a.toolPlan(profile,{...info,available:['node','npm']},files),undefined)
 const plan=a.toolPlan(profile,info,files)
 files.set('web/package-lock.json',Buffer.from('different'))
 const next=a.toolPlan(profile,info,files)
 assert.equal(next.name,plan.name)
 assert.notEqual(next.dependencies,plan.dependencies)
 const calls=[]
 const admin=a.createImageAdmin(async q=>{calls.push(q);return q.op==='list'?catalog:applied(q)})
 const [result,parallel]=await Promise.all([a.prepareTools(plan,()=>{},admin),a.prepareTools(plan,()=>{},admin)])
 assert.deepEqual(result,parallel)
 assert.equal(calls.filter(q=>q.op==='build').length,1)
 const py=a.toolPlan(profile,{...info,available:['python3','pip']},new Map([['requirements.txt',Buffer.from('six')]]))
 assert.ok(py.packages.includes('python3-venv'))
 assert.equal(a.toolsPresent(py.packages,{...info,available:['python3','pip']}),false)
 assert.equal(a.toolsPresent(py.packages,{...info,available:['python3','pip3'],packages:['python3-venv']}),true)
 assert.equal(a.toolsPresent(py.packages,{...info,available:['python3','pip3'],packages:['python3-venv'],venv_ready:false}),false)
 assert.equal(a.toolsPresent(plan.packages,info),false)
 assert.equal(a.toolsPresent(plan.packages,{...info,available:['node','npm']}),true)
 const existing={...base,name:plan.name,source_revision:base.revision,revision:'image.ready',installed_packages:['nodejs','npm']}
 const lookup=async()=>({...catalog,items:[base,existing]})
 assert.equal((await a.prepareTools(plan,()=>{},lookup)).revision,existing.revision)
 existing.source_revision='image.changed'
 assert.equal(await a.prepareTools(plan,()=>{},lookup),undefined)
 existing.source_revision=base.revision
 existing.package_managers=true
 existing.installed_packages=['nodejs']
 assert.equal(await a.prepareTools(plan,()=>{},lookup),undefined)
 await assert.rejects(a.prepareTools(plan,()=>{throw Error('revoked')},lookup),/revoked/)
 assert.equal(result.image,plan.name)
 assert.equal(calls.at(-1).from_revision,base.revision)
 assert.doesNotMatch(JSON.stringify(calls),/synthetic-lock|package-lock|web\//)
})
test('list and check forward only fixed operations, ensure reuses the installed inventory and pins',async t=>{
 const api=await setup(t),calls=[]
 const admin=api.createImageAdmin(async q=>{calls.push(q);return catalog})
 assert.deepEqual(await admin({op:'list'}),catalog)
 assert.deepEqual(await admin({op:'check'}),catalog)
 const result=await admin({op:'ensure',name:'studio',pypi:['six==1.17.0'],wheels:['trimesh'],
  packages:['ffmpeg','python3','jq'],blender:true,package_managers:true,offline:true})
 assert.deepEqual(result.compute,{image:'studio',revision:studio.revision})
 assert.equal(result.reused,true)
 assert.deepEqual(calls,[{op:'list'},{op:'check'},{op:'list'}])
 for(const field of [{packages:['-source']},{pypi:['https://invalid.test/pkg']},{name:'../bad'},{script:'pip'}])
  assert.equal(api.imageAdminRequest.safeParse({op:'ensure',name:'studio',...field}).success,false)
})
test('ensure prepares GPU mount points once on a legacy image and reports the verified revision',async t=>{
 const api=await setup(t),calls=[]
 let source={...base,gpu_mounts:false}
 const admin=api.createImageAdmin(async q=>{
  if(q.op==='list')return {...catalog,items:[source]}
  calls.push(q)
  source={...source,gpu_mounts:true,revision:'image.ready'}
  return {...catalog,items:[source],applied_revision:source.revision}
 })
 const request={op:'ensure',name:'default',gpu_runtime:true,offline:true}
 assert.equal((await admin(request)).compute.revision,'image.ready')
 assert.equal(calls[0].from_revision,base.revision)
 assert.deepEqual(calls[0].packages,[])
 assert.equal((await admin(request)).reused,true)
 assert.equal(calls.length,1)
})
test('slow ensure returns a status receipt, persists the SHA and guards both revisions across callers',async t=>{
 const api=await setup(t),calls=[]
 const gate=Promise.withResolvers()
 const admin=api.createImageAdmin(async q=>{
  calls.push(q)
  assert.deepEqual(api.imageRequest.parse(q),q)
  if(q.op==='resolve')return {...catalog,resolved:[pin]}
  if(q.op==='build'){await gate.promise;return applied(q)}
  return catalog
 })
 const q={op:'ensure',name:'new-image',operation_id:'new-image-1',from:'default',
  packages:['jq','jq','python3'],pypi:['six'],wheels:['trimesh'],blender:true,package_managers:true}
 const first=await admin(q)
 assert.equal(first.status,'running')
 assert.equal(first.phase,'building')
 assert.equal((await admin(q)).status,'running')
 await assert.rejects(admin({...q,blender:false}),/内容不一致/)
 const plan=calls.at(-1)
 assert.equal(plan.expected_revision,'')
 assert.equal(plan.from_revision,base.revision)
 assert.deepEqual(plan.pypi,[pin])
 assert.deepEqual(plan.packages,['blender-official','jq','npm','python3-pip','python3-venv'])
 gate.resolve()
 await new Promise(resolve=>setImmediate(resolve))
 api.closeStorage()
 const next=api.createImageAdmin(async()=>{throw Error('duplicate call')})
 const result=await next(first.poll)
 assert.equal(result.status,'completed')
 assert.deepEqual(result.compute,{image:q.name,revision:'image.new'})
 assert.deepEqual(await next(q),result)
 assert.deepEqual(calls.map(x=>x.op),['list','resolve','build'])
})
test('unknown update or rollback receipt replays the same inner UUID, never a new toggle',async t=>{
 const api=await setup(t)
 for(const op of ['update','rollback']){
  const plans=[]
  const admin=api.createImageAdmin(async q=>{
   if(q.op==='list')return catalog
   plans.push(q)
   return plans.length===1?{error_code:'unavailable'}:applied(q)
  })
  const q={op,name:'studio'}
  const first=await admin(q)
  assert.equal(first.status,'interrupted')
  assert.equal((await admin(q)).operation_id,first.operation_id)
  api.closeStorage()
  const status={op:'status',operation_id:first.operation_id,retry:true}
  const receipt=await admin(status)
  assert.equal(receipt.status,'completed')
  assert.deepEqual(receipt,await admin(status))
  assert.deepEqual(receipt,await admin(q))
  assert.equal(plans.length,2)
  assert.deepEqual(plans[0],plans[1])
  assert.equal(plans[0].expected_revision,studio.revision)
  if(op==='update'){
   assert.equal(plans[0].refresh_packages,true)
   assert.equal(plans[0].cli,catalog.recommended_cli)
  }else assert.equal(receipt.revision,studio.previous)
 }
})
test('offline mode never resolves online, mismatched locks, source revisions and unsupported versions stop before build',async t=>{
 const api=await setup(t),calls=[]
 const admin=api.createImageAdmin(async q=>{calls.push(q.op);return catalog})
 for(const [request,error] of [
  [{offline:true,pypi:['somepkg']},'offline_pin_required'],[{pypi:['six==2']},'conflict'],
  [{pypi:[pin.replace(/a{64}/,'b'.repeat(64))]},'conflict'],[{expected_revision:'image.other'},'revision'],
  [{cli:'0.999.0'},'cli'],[{wheels:['unknown']},'wheel']
 ])assert.equal((await admin({op:'ensure',name:'studio',...request})).error_code,error)
 assert.ok(calls.every(op=>op==='list'))
})
test('legacy image reports base and component packages separately from additions',{skip:process.platform==='win32'&&'Linux image catalog requires fcntl'},()=>{
 const result=execFileSync(process.platform==='win32'?'python':'python3',['-I','-B','-c',`
import json,runpy,sys
sys.path.insert(0,'test/deployment')
from test_images import Images,api
case=Images()
case.setUp()
try:
 (case.img/'etc/relay-components.json').write_text(json.dumps({'helpers':{'packages':['jq'],'commands':['jq']}}))
 (case.img/'etc/relay-image.json').write_text(json.dumps({'packages':['ffmpeg']}))
 print(json.dumps(api['catalog'](case.base)['items'][0]))
finally:
 case.doCleanups()
 `],{encoding:'utf8'})
 const item=JSON.parse(result)
 assert.deepEqual(item.installed_packages,['ffmpeg','jq','python3'])
 assert.deepEqual(item.packages,['ffmpeg'])
})

test('failed self-check can retry a pinned plan while an indeterminate activation requires a catalog check',async t=>{
 const api=await setup(t),plans=[]
 const admin=api.createImageAdmin(async q=>{
  if(q.op==='list')return catalog
  if(q.op==='rollback')return {error_code:'interrupted'}
  plans.push(q)
  return plans.length===1?{error_code:'probe'}:applied(q)
 })
 const first=await admin({op:'ensure',name:'studio-copy',from:'default',offline:true,pypi:[pin]})
 assert.equal(first.error_code,'probe')
 assert.equal(first.retryable,true)
 const result=await admin({op:'status',operation_id:first.operation_id,retry:true})
 assert.equal(result.status,'completed')
 assert.equal(plans.length,2)
 assert.notEqual(plans[0].operation_id,plans[1].operation_id)
 assert.deepEqual({...plans[0],operation_id:plans[1].operation_id},plans[1])
 const unknown=await admin({op:'rollback',name:'studio'})
 assert.equal(unknown.error_code,'check_catalog')
 assert.equal(unknown.retryable,false)
 assert.deepEqual(await admin({op:'status',operation_id:unknown.operation_id,retry:true}),unknown)
})
