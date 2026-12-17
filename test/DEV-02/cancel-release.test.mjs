import assert from 'node:assert/strict'
import test,{after} from 'node:test'
import {setTimeout as delay} from 'node:timers/promises'
import {fixture} from '../qa/fixture.mjs'

const {api,make,close}=await fixture(`
  export {config} from './src/task-policy.js'
  export {requestStop} from './src/orchestration/control.js'
  export {leaseProbe} from './src/orchestration/leases.js'
  export {startAuto,active} from './src/automatic.js'
  export {shared} from './src/transport/circuit.js'
  export {closeWindows} from './src/transport/window.js'
`)
after(()=>{api.shared.close();api.closeWindows();close()})
const lease=id=>api.store().db.prepare('SELECT pid,ticket FROM leases WHERE job=?').get(id)
const notices=(id,after=0)=>api.eventsSince(id,after).flatMap(e=>e.notifications??[]).map(n=>n.kind)

function started(sdkExecution){
  const r=make()
  const stale=api.lease(r.id)
  stale()
  const release=api.lease(r.id)
  r.status='answered';r.pid=process.pid;r.reply=1;r.result={answer:'已存答复'}
  r.context.terminal={controlled:true,uncertain:true,pending:['未核实操作'],retryable:true}
  if(sdkExecution)r.context.sdkExecution=sdkExecution
  r.context.restorable=true
  api.persist(r)
  api.enqueue(r.id,'待核对消息')
  api.requestStop(r.id,'cancel')
  return {id:r.id,stale,release}
}

test('取消保留原租约，旧回调不能释放新租约。原持有者仅释放一次，保留未核实操作、答复和排队内容',()=>{
  const {id,stale,release}=started()
  const prior=api.read(id)
  assert.equal(prior.status,'cancelled')
  assert.equal(prior.pid,process.pid)
  assert.ok(lease(id))
  stale()
  assert.ok(lease(id))
  assert.equal(api.recoverOrphans().tasks,0)
  assert.ok(!notices(id).includes('resource.released'))
  release();release()
  assert.equal(lease(id),undefined)
  const next=api.read(id)
  assert.equal(next.status,'cancelled')
  assert.equal(next.pid,undefined)
  assert.equal(next.context.restorable,false)
  assert.deepEqual(next.context.terminal,{controlled:false,uncertain:true,pending:['未核实操作'],retryable:false})
  assert.deepEqual(next.result,prior.result)
  assert.deepEqual(notices(id,prior.event).sort(),['control.released','resource.released'])
  const cp=api.readCheckpoint(id)
  assert.equal(cp.record.pid,undefined)
  assert.equal(cp.record.event,next.event)
  assert.equal(cp.queue[0].message,'待核对消息')
  assert.throws(()=>api.persist(prior),/冲突/)
  assert.throws(()=>api.lease(id),/不可执行/)
})

function exited(t,id){
  const old=lease(id)
  t.mock.method(process,'kill',(pid,signal)=>{
    assert.equal(pid,old.pid)
    assert.equal(signal,0)
    throw Object.assign(Error('模拟退出'),{code:'ESRCH'})
  })
}

test('任务已取消后持有者退出，重开时清理对应租约与记录，不重启也不重复记释放',t=>{
  const {id,release}=started()
  exited(t,id)
  api.closeStorage()
  assert.deepEqual(api.recoverOrphans(),{leases:1,deliveries:0,tasks:1})
  release()
  assert.deepEqual(api.recoverOrphans(),{leases:0,deliveries:0,tasks:0})
  const r=api.read(id)
  assert.equal(r.status,'cancelled')
  assert.equal(r.pid,undefined)
  assert.equal(r.context.terminal.controlled,false)
  assert.deepEqual(r.context.terminal.pending,['未核实操作'])
  assert.equal(notices(id).filter(k=>k==='resource.released').length,1)
})

test('下一次申请先发现旧持有者退出，也要清除已取消任务的控制权，旧回调不影响后来者',t=>{
  const {id,release}=started()
  exited(t,id)
  const event=api.read(id).event
  const stop=api.leaseProbe('demo')
  stop()
  assert.ok(lease(id),'健康检查不抢先丢弃任务清理凭据')
  assert.equal(api.read(id).event,event)
  const next=make()
  const done=api.lease(next.id)
  try{
    assert.equal(api.read(id).pid,undefined)
    assert.equal(api.read(id).context.terminal.controlled,false)
    release()
    assert.ok(lease(next.id))
    assert.equal(notices(id).filter(k=>k==='resource.released').length,1)
  }finally{done()}
})

test('取消后尚无工具回执，核对记录写入失败时租约和通知同事务回滚，重试后仍待核实',()=>{
  const {id,release}=started({execution_id:'test-one',state:'started'})
  const db=api.store().db,event=api.read(id).event
  db.exec("CREATE TRIGGER no_release BEFORE INSERT ON checkpoints BEGIN SELECT RAISE(ABORT,'offline failure'); END")
  try{assert.throws(release,/offline failure/)}
  finally{db.exec('DROP TRIGGER no_release')}
  assert.ok(lease(id))
  assert.equal(api.read(id).event,event)
  assert.deepEqual(notices(id,event),[])
  release()
  assert.equal(lease(id),undefined)
  assert.equal(api.read(id).context.sdkExecution.state,'uncertain')
  assert.deepEqual(notices(id,event).sort(),['control.released','resource.released','tool.uncertain'])
})

function sdkJob(){
  api.config.providers.offline={...api.config.providers.demo,backend:'sdk',baseURL:'http://127.0.0.1:1/v1'}
  const job=api.jobInput.parse({provider:'offline',approved_providers:['offline'],task:'离线取消',classification:'public',timeout:10})
  return api.startAuto(job,'offline',new Map())
}

test('SDK 未获运行租约时不发布进程标识，不虚报释放或占用环境',async()=>{
  const holders=[api.leaseProbe('offline'),api.leaseProbe('offline')]
  try{
    const {id}=sdkJob()
    for(let i=0;i<150&&api.active.has(id);i++)await delay(10)
    assert.equal(api.active.has(id),false)
    assert.equal(api.read(id).status,'failed')
    assert.equal(lease(id),undefined)
    assert.equal(api.read(id).pid,undefined)
    assert.ok(!notices(id).includes('resource.released'))
  }finally{holders.forEach(done=>done())}
})

test('SDK 目录查询在途取消，任务终态不会被迟到结果覆盖，移除活动控制器及运行租约',{timeout:10000},async t=>{
  const started=Promise.withResolvers(),reply=Promise.withResolvers()
  const calls=[]
  t.mock.method(globalThis,'fetch',async url=>{
    calls.push(String(url))
    started.resolve()
    return reply.promise
  })
  const {id}=sdkJob()
  await started.promise
  assert.ok(lease(id))
  api.requestStop(id,'cancel')
  api.active.get(id)?.abort()
  reply.resolve(Response.json({data:[{id:'synthetic'}]}))
  for(let i=0;i<150&&(api.active.has(id)||lease(id));i++)await delay(10)
  t.diagnostic(JSON.stringify({active:api.active.has(id),leased:!!lease(id),pidPresent:!!api.read(id).pid,notices:notices(id)}))
  assert.equal(api.active.has(id),false)
  assert.equal(lease(id),undefined)
  assert.equal(api.read(id).status,'cancelled')
  assert.equal(api.read(id).pid,undefined)
  assert.deepEqual(calls,['http://127.0.0.1:1/v1/models'])
  assert.equal(notices(id).filter(k=>k==='resource.released').length,1)
})

test('休眠会话可直接关闭，保留已完成答复和检查点',()=>{
 const r=make()
 r.status='sleeping';r.pid=undefined;r.reply=1;r.result={answer:'休眠前已保存'}
 api.persist(r)
 const result=api.requestStop(r.id,'finish',r.event)
 assert.equal(result.status,'completed')
 assert.equal(api.read(r.id).result.answer,'休眠前已保存')
 assert.equal(api.readCheckpoint(r.id).record.status,'completed')
})
