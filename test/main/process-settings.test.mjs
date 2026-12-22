import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {writeFileSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {build} from 'esbuild'
import {testTemp} from '../temp.mjs'

const instructions={schema:'relay-instructions/1',agents:{enabled:true,text:'Check the task before answering.'},
 skills:[{enabled:true,text:'---\nname: review-task\ndescription: Handle the review.\n---\nUse local instructions only.'}]}
async function fixture(t) {
 const dir=testTemp('process-settings-'),out=join(dir,'api.mjs')
 const before=process.env.LOCALAPPDATA
 process.env.LOCALAPPDATA=dir
 let api
 t.after(()=>{
  api?.closeStorage()
  if(before===undefined)delete process.env.LOCALAPPDATA
  else process.env.LOCALAPPDATA=before
  rmSync(dir,{recursive:true,force:true})
 })
 writeFileSync(join(dir,'profiles.json'),JSON.stringify({providers:{fixture:{backend:'codex',model:'original',
  secret:'FIXTURE_KEY',baseURL:'https://process.example.org/v1'}},roles:{general:'Review the task'}}))
 await build({platform:'node',format:'esm',bundle:true,outfile:out,packages:'external',
  stdin:{resolveDir:process.cwd(),contents:[
   "export {jobInput} from './src/policy.ts'",
   "export {create,read,persist,sleepJob,readCheckpoint,closeStorage,enqueue} from './src/state.ts'",
   "export {taskTools} from './src/application/tools.ts'",
   "export {toolPolicy} from './src/permissions/live-tools.ts'",
   "export {localProcessSettings as op} from './src/application/process-settings.ts'",
   "export {localInstructionProfile} from './src/application/instruction-profile.ts'",
   "export {wakePlan,bindingFingerprint} from './src/runtime/idle.ts'",
   "export {freezeWork,thawWork} from './src/runtime/progress.ts'",
   "export {nativeTaskSkills} from './src/extensions/native-skills.ts'",
   "export * from './src/runtime/process-settings.ts'"
  ].join('\n')}})
 api=await import(pathToFileURL(out))
 const create=(extra={})=>api.create(randomUUID(),api.jobInput.parse({task:'Review this project',provider:'fixture',
  approved_providers:['fixture'],classification:'public',network:'disabled',...extra}),'fixture',new Map()).id
 const get=job_id=>api.op({op:'get',job_id})
 const change=(s,params={})=>{
  const {profile,...desired}=s.desired
  return {job_id:s.job_id,operation_id:randomUUID(),settings_token:s.settings_token,expected_version:s.event,
   revision:s.revision,op:'set',...desired,...params}
 }
 return {...api,create,get,change}
}
test('单任务切换保持独立的工具授权，拒绝过期表单，站点、目录及助手默认设置保持原样',async t=>{
 const a=await fixture(t),id=a.create(),other=a.create()
 const r=a.read(id)
 await a.taskTools({op:'set',job_id:id,revision:r.revision,expected_version:r.event,policy_version:0,
  operation_id:randomUUID(),confirmed:true,review_seconds:123,
  choice:{list_files:false,read_file:false,write_file:false,run:'off',web_search:true}})
 const policy=a.toolPolicy(a.read(id))
 const current=a.get(id),q=a.change(current,{model:'alternate',effort:'high',max_turns:15,idle:false,instructions})
 const receipt=a.op(q)
 assert.equal(receipt.state,'saved')
 assert.deepEqual(a.op(q),receipt)
 assert.throws(()=>a.op(a.change(current)),/变化/)
 assert.throws(()=>a.op({...a.change(a.get(id)),provider:'other'}))
 assert.throws(()=>a.op(a.change(a.get(id),{instructions:{...instructions,skills:[{enabled:true,text:'Invalid'}]}})))
 const next=a.read(id)
 assert.equal(next.revision,2)
 assert.equal(next.staged,r.staged)
 assert.equal(next.provider,r.provider)
 assert.equal(next.model,'alternate')
 assert.equal(next.job.model,'alternate')
 assert.equal(next.job.effort,'high')
 assert.equal(next.job.max_turns,15)
 assert.equal(next.context.configSnapshot.continuity.idle,false)
 assert.deepEqual(a.toolPolicy(next).choice,policy.choice)
 assert.equal(a.toolPolicy(next).review_seconds,123)
 assert.equal(a.nativeTaskSkills(next,new Map())[0].id,'review-task')
 assert.equal(a.get(other).current.model,'original')
 assert.equal(a.get(other).current.profile,null)
 assert.equal(a.get(a.create()).current.profile,null)
 assert.equal(a.op(a.change(a.get(id),{instructions:'off'})).state,'saved')
 assert.equal(a.get(id).current.profile,null)
})
test('在途请求单独登记待应用设置，允许撤销，预算与时限分开生效，保存后续聊保留用量',async t=>{
 const a=await fixture(t),id=a.create()
 const r=a.read(id)
 r.status='running';r.pid=process.pid
 Object.assign(r.context,{processControl:true,binding:a.bindingFingerprint(r),deadline:Date.now()+99999})
 r.meter.turns=4;r.meter.used=3200
 a.persist(r)
 const form=a.get(id)
 r.meter.used+=800
 a.persist(r)
 assert.equal(a.op(a.change(form,{model:'alternate'})).state,'restart')
 assert.equal(a.read(id).model,'original')
 const pending=a.get(id)
 assert.equal(pending.desired.model,'alternate')
 assert.throws(()=>a.op(a.change(form)),/变化/)
 const {job_id,settings_token,expected_version,operation_id,revision}=a.change(pending)
 assert.equal(a.op({op:'discard',job_id,settings_token,expected_version,operation_id,revision}).state,'discarded')
 assert.deepEqual(a.get(id).pending,[])
 assert.equal(a.op(a.change(a.get(id),{model:'alternate',timeout:600,idle_minutes:2,max_turns:24,token_budget:8000,instructions})).state,'restart')
 const change=a.requested(r)
 a.applyLiveSettings(r,change)
 assert.equal(r.job.max_turns,24)
 assert.equal(r.job.token_budget,8000)
 assert.equal(r.context.configSnapshot.continuity.idle_minutes,2)
 assert.equal(r.model,'original')
 assert.ok(r.context.deadline)
 assert.equal(r.revision,1)
 assert.equal(r.job.timeout,600)
 assert.ok(r.context.deadline>Date.now()+595000)
 assert.deepEqual(a.get(id).pending.sort(),['model','profile'])
 r.result={answer:'previous reply'};r.reply=1;r.status='answered';r.context.restorable=true
 a.persist(r)
 a.sleepJob(id,r.event,Date.now(),a.prepareRestart(a.requested(r)))
 const sleeping=a.read(id)
 assert.equal(sleeping.status,'sleeping')
 assert.equal(sleeping.model,'alternate')
 assert.equal(sleeping.revision,2)
 assert.equal(sleeping.job.timeout,600)
 assert.equal(sleeping.context.deadline,undefined)
 assert.equal(sleeping.meter.turns,4)
 assert.equal(sleeping.meter.used,4000)
 assert.equal(a.readCheckpoint(id).reason,'settings')
 assert.deepEqual(a.get(id).pending,[])
 a.enqueue(id,'Continue reviewing')
 const plan=a.wakePlan(a.read(id),2,'Continue reviewing')
 assert.ok(plan.prompt.includes(instructions.agents.text))
 assert.match(plan.prompt,/Available skills: review-task/)
 assert.doesNotMatch(plan.prompt,/Use local instructions only/)
})
test('中断后切换模型保留已保存副本，拒绝不匹配的检查点',async t=>{
 const a=await fixture(t),id=a.create({workspace:'isolated-copy',tools:['filesystem','shell'],classification:'approved-copy'})
 const r=a.read(id)
 r.status='interrupted';r.context.binding=a.bindingFingerprint(r)
 const base=new Map([['x.txt',Buffer.from('initial')]])
 await a.freezeWork(r,base,async()=>new Map([['x.txt',Buffer.from('changed')]]),[{name:'prior'}])
 a.persist(r)
 a.op(a.change(a.get(id),{model:'alternate'}))
 const updated=a.read(id)
 assert.equal(a.thawWork(updated,base).files.get('x.txt').toString(),'changed')
 updated.context.workPoint.scope='invalid'
 a.persist(updated)
 assert.throws(()=>a.op(a.change(a.get(id),{effort:'low'})),/检查点/)
 assert.equal(a.read(id).revision,updated.revision)
})
