import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {build} from 'esbuild'

const {outputFiles}=await build({entryPoints:['frontend/components/schedule.ts'],
  bundle:true,write:false,format:'esm',target:'es2022',platform:'browser'})
const {scheduleFields,readSchedule,scheduleReport}=await import('data:text/javascript;base64,'+
  Buffer.from(outputFiles[0].contents).toString('base64'))
const job=(title,status='running')=>({id:randomUUID(),title,status,provider:'demo',role:'general',assistant_id:'default'})
const one=job('审查'),two=job('核验'),three=job('整理','answered'),closed=job('已结束','closed')
const jobs=[one,two,three,closed]
const selected=id=>({['depends_'+id]:id})
const read=(fields={},available=jobs)=>readSchedule({scheduled:'yes',...fields},available)
const waiting=({job_id=one.id,wait_reasons=[],...other}={})=>({job_id,status:'queued',provider:'demo',
  schedule:{priority:0,group:'default',depends_on:[two.id]},wait_reasons,queue_wait_ms:12345,...other})

test('未排队不生成计划，排队默认等待完整答复，保留既有输入字段',()=>{
  assert.equal(readSchedule({priority:'99',depends:'无效',requirement:'verified'},jobs),undefined)
  assert.deepEqual(read(),{priority:0,group:'default',depends_on:[]})
  const s=scheduleFields(jobs)
  for(const name of ['scheduled','priority','group','deadline','depends','requirement'])assert.ok(s.includes('name="'+name+'"'))
  assert.match(s,/收到完整答复（默认）/)
  assert.match(s,/不会自动共享答复、文件或权限/)
  assert.match(s,/name="scheduled" value="yes"/)
  assert.ok(s.includes('name="depends_'+closed.id+'" value="'+closed.id+'" disabled'))
  assert.match(scheduleFields([]),/粘贴已有任务/)
})

test('勾选与粘贴的前置任务去重，列表重排不改变所选编号，可选择核验或本人接受',()=>{
  const unloaded=randomUUID(),deadline='2099-12-31T23:53'
  const base={priority:'7',group:'  绘图组  ',deadline,...selected(two.id),...selected(one.id),
    depends:[two.id,three.id,one.id.toUpperCase(),unloaded].join('，\n, ')}
  const expected={priority:7,group:'绘图组',depends_on:[two.id,one.id,three.id,unloaded],deadline:new Date(deadline).getTime()}
  assert.deepEqual(read(base,[...jobs].reverse()),expected)
  for(const requirement of ['verified','accepted']){
    const values=Object.freeze({...base,requirement})
    assert.deepEqual(read(values),{...expected,requirement})
    assert.throws(()=>read({requirement}),/前置任务/)
  }
  assert.throws(()=>read({requirement:'other',depends:unloaded}),/条件/)
  assert.throws(()=>read(selected(unloaded)),/已变化/)
  assert.throws(()=>read({['depends_'+two.id]:one.id}),/已变化/)
})

test('已取消、失败或关闭不能充当前置任务，校验编号、项数、优先级、分组与截止时间',()=>{
  for(const status of ['failed','cancelled','closed']){
    const row=job('结束的任务',status)
    assert.throws(()=>read(selected(row.id),[row]),/取消、关闭或失败/)
    assert.throws(()=>read({depends:row.id},[row]),/取消、关闭或失败/)
  }
  for(const depends of ['not-id',one.id+'x','<svg onload=x>'])assert.throws(()=>read({depends}),/完整的前置任务编号/)
  const ids=Array.from({length:101},()=>randomUUID())
  assert.equal(read({depends:ids.slice(0,100).join(' ')}).depends_on.length,100)
  assert.throws(()=>read({depends:ids.join(',')}),/100/)
  for(const priority of ['10','-1','1.5','NaN'])assert.throws(()=>read({priority}),/优先级/)
  assert.throws(()=>read({group:'x'.repeat(65)}),/64/)
  for(const deadline of ['无效','2020-01-01T00:00','2099-02-30T12:15'])assert.throws(()=>read({deadline}),/截止时间/)
})

test('队列显示中文依赖、资源和站点等待原因，保留跳转、等待时长和本地日期',()=>{
  const wait_reasons=['dependency','dependency_verified','dependency_accepted','dependency_failed',
    'incomplete','deadline','paused','assistant_scope','project_instructions','provider_unavailable',
    'cooldown','provider_limit','window_requests','window_tokens','window_estimate','environment','invalid_budget',
    'global_slots','provider_slots','shared_slots','group_slots','input_bytes','tokens',
    'cpu','memory','disk','cpu_unknown','memory_unknown','disk_unknown']
  const rows=[waiting({wait_reasons,next_window_at:Date.now()+60000,queue_wait_ms:7350000,
    schedule:{group:'文案',priority:4,depends_on:[two.id],requirement:'verified',deadline:Date.now()+120000}})]
  const s=scheduleReport(rows,jobs)
  assert.doesNotMatch(s,/其他等待原因/)
  assert.equal((s.match(/<li>/g)??[]).length,wait_reasons.length)
  for(const v of ['完整答复','核验通过','本人接受','取消、关闭或失败','共享并发名额','滚动窗口','排队截止',
    '2 小时 2 分','文案','data-do="job" data-arg="'+one.id+'"','data-do="job" data-arg="'+two.id+'"'])
    assert.ok(s.includes(v),v)
  assert.match(scheduleReport([],jobs),/没有排队任务/)
  assert.match(scheduleReport([waiting()],[]),/等待下一轮调度/)
  assert.match(scheduleReport([waiting({paused:true})],[]),/已暂停/)
  assert.match(scheduleReport([waiting({schedule:undefined})],[]),/调度信息不完整/)
  assert.throws(()=>scheduleReport(undefined,jobs),/调度队列/)
})

test('任务标题、站点、未知原因和分组均转义，任务编号无法注入按钮或脚本',()=>{
  const raw='"><img src=x onerror="oops">',unsafe={...one,title:raw,assistant_id:raw,project:raw}
  const data=[unsafe,{...unsafe,id:raw},...Array.from({length:25},()=>job('其他任务'))]
  const fields=scheduleFields(data)
  assert.match(fields,/第 21 至 26 项/)
  assert.match(fields,/&lt;img/)
  assert.doesNotMatch(fields,/<img|onerror="oops"/)
  const s=scheduleReport([waiting({provider:raw,wait_reasons:[raw,'constructor','__proto__'],schedule:{
    group:raw,priority:0,depends_on:[raw,two.id],requirement:'accepted'}}),waiting({job_id:raw}),null],data)
  assert.match(s,/&lt;img/)
  assert.match(s,/其他等待原因 · __proto__/)
  assert.match(s,/任务编号无效/)
  assert.match(s,/前置任务均需本人接受答复/)
  assert.doesNotMatch(s,/<img|onerror="oops"|function Object/)
})
