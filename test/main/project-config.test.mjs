import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {test} from 'node:test'
import path from 'node:path'
import fs from 'node:fs'
import {desk,mcp,sandbox} from '../demo/helpers.mjs'

const provider='xingchi'
const project_id='alpha'
const job={task:'只分析选中副本',provider}
const mainJob={...job,approved_providers:[provider],classification:'public'}
const local={action:'local_config',assistant_id:'default'}
const apiWrite=(expected_version=0)=>({expected_version,operation_id:randomUUID()})
const edit=(expectedProjectVersion,values,opts={})=>({...local,layer:'project',project_id,expectedVersion:0,op:'set',
 expectedProjectVersion,operationId:randomUUID(),values,...opts})
test('绑定项目的 CLI 设置独立于助手版本、空项目、同名项目的另一助手和不同项目',async t=>{
 const env=sandbox(t),{post,server,state}=await desk(t,env,false),call=await mcp(t,env,server)
 const write=edit(0,{model_verbosity:'high',model:'alpha-only',instructions:'项目专属文字'})
 const initial=await post('action',write)
 assert.deepEqual([initial.version,initial.project_version],[0,1])
 assert.deepEqual(await post('action',write),initial)
 await post('action',{...write,project_id:undefined},400)
 await post('action',{...write,values:{model:'changed'}},400)
 await post('action',{...write,project_id:'../outside'},400)
 assert.deepEqual((await post('action',{...local,op:'get'})).runtime,{})
 await post('action',edit(0,{model:'beta-only'},{project_id:'beta'}))
 await call('assistant_create',{assistant_id:'two',values:{},...apiWrite()})
 await call('assistant_config',{op:'set',project_id,layer:'project',values:{model:'changed'},...apiWrite()},true)
 const safe=await call('assistant_config',{op:'get',project_id})
 assert.equal(safe.project_version,1)
 assert.equal(safe.runtime.model,'alpha-only')
 assert.doesNotMatch(JSON.stringify(safe),/项目专属文字/)
 const root=path.join(state,'inbox',project_id)
 fs.mkdirSync(root,{recursive:true})
 fs.writeFileSync(path.join(root,'only.txt'),'模拟文字')
 for(const [args,expected,verbosity] of [[{},null,null],[{project_id:'beta'},'beta-only',null],
      [{project_id,assistant_id:'two'},null,null],[{project_id},'alpha-only','high']]){
  const {id}=await post('new',{...job,...args})
  const detail=await post('detail',{id})
  assert.equal(detail.project,args.project_id)
  if(expected)assert.equal(detail.model,expected)
  else assert.doesNotMatch(detail.model,/^(alpha|beta)-only$/)
  assert.equal(detail.config_snapshot.cli.model_verbosity??null,verbosity)
  assert.equal(detail.config_snapshot.project_id,args.project_id)
  assert.deepEqual(detail.inputs,[])
  assert.doesNotMatch(detail.preview,/项目专属文字|only.txt|模拟文字|alpha|beta/)
  await post('cancel',{id})
 }
 const req={...mainJob,project_id,project_version:1}
 const text=await call('worker_spawn',{...req,...apiWrite()})
 assert.equal(text.model,'alpha-only')
 assert.equal(text.config_snapshot.sources.model,'project')
 const copy={...mainJob,classification:'approved-copy',workspace:'isolated-copy',bundle:project_id,
  file_access:'read',tools:['filesystem'],selected_files:[{file:'only.txt'}]}
 await call('worker_spawn',{...copy,project_id:'unrelated',...apiWrite()},true)
 const bound=await call('worker_spawn',{...copy,...apiWrite()})
 assert.equal(bound.model,'alpha-only')
 assert.equal(bound.config_snapshot.project_version,1)
 assert.deepEqual((await post('detail',{id:bound.job_id})).inputs.map(item=>item.file),['only.txt'])
 const queued=await call('worker_enqueue',{job:req,depends_on:[text.job_id],...apiWrite()})
 await post('action',edit(1,{model:'alpha-next'}))
 for(const original of [text,bound,queued]){
  const seen=await call('worker_status',{job_id:original.job_id})
  assert.equal(seen.model,'alpha-only')
  assert.equal(seen.config_snapshot.project_version,1)
  assert.equal(seen.usage.turns,0)
 }
 await call('worker_spawn',{...req,...apiWrite()},true)
 assert.equal((await call('assistant_config',{op:'export'})).values.model,undefined)
 await call('assistant_config',{op:'set',values:{model_reasoning_effort:'ultra'},...apiWrite()})
 const copied=await call('assistant_config',{op:'copy',assistant_id:'two',from:'default',...apiWrite(1)})
 assert.deepEqual(copied.runtime,{model_reasoning_effort:'ultra'})
})
test('项目预览、单独回滚、跨窗口版本冲突与重启后回执',async t=>{
 const env=sandbox(t),panel=await desk(t,env,false),post=panel.post
 await post('action',edit(0,{model:'one'}))
 const q=edit(1,{model:'two'})
 const preview=await post('action',{...q,op:'preview'})
 assert.equal(preview.changes[0].before,'one')
 assert.equal(preview.project_version,1)
 const receipt=await post('action',q)
 await post('action',{...q,operationId:randomUUID()},400)
 const read=async(project_version)=>post('action',{...local,op:'get',project_id,project_version})
 assert.equal((await read(1)).runtime.model,'one')
 const back=edit(2,undefined,{op:'rollback',project_version:1})
 const reverted=await post('action',back)
 assert.equal(reverted.runtime.model,'one')
 assert.equal(reverted.project_version,3)
 const assistant=await post('action',{...local,op:'set',expectedVersion:0,operationId:randomUUID(),values:{model:'override'}})
 const overridden=await read()
 assert.equal(overridden.runtime.model,'override')
 assert.equal(overridden.project_values.model,'one')
 await post('action',edit(3,{model:'other'}),400)
 const reset=edit(3,undefined,{expectedVersion:assistant.version,op:'rollback',project_version:0})
 assert.deepEqual((await post('action',reset)).project_values,{})
 assert.deepEqual((await post('action',{...local,op:'history',project_id})).history.map(r=>r.version),[4,3,2,1])
 await panel.stop()
 const again=await desk(t,env,false)
 assert.deepEqual(await again.post('action',q),receipt)
 const now=await again.post('action',{...local,op:'get',project_id})
 assert.equal(now.project_version,4)
 assert.equal(now.runtime.model,'override')
})
