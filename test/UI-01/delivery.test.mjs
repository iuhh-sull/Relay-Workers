import {test,after} from 'node:test'
import {randomUUID} from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {pathToFileURL} from 'node:url'
import {build} from 'esbuild'
import assert from 'node:assert/strict'

const dir=fs.mkdtempSync(path.join(import.meta.dirname,'messages-'))
let api
after(()=>{api?.closeStorage();fs.rmSync(dir,{recursive:true,force:true})})
for(const name of ['HOME','LOCALAPPDATA','USERPROFILE','APPDATA','TMPDIR'])process.env[name]=dir
globalThis.fetch=async()=>{throw Error('仅允许离线验证')}
const js=await build({stdin:{resolveDir:process.cwd(),contents:`
 export * from './src/state.js'
 export {jobInput,state} from './src/policy.js'
 export {DeskSession} from './src/application/delivery.js'
 export {prepareDraft} from './src/sessions/queue.js'
 export {deskAction} from './src/application/workbench.js'
 export {recordInteractions} from './src/context/index.js'
`},write:false,bundle:true,packages:'external',platform:'node',format:'esm',target:'node24'})
const moduleFile=path.join(dir,'test.mjs')
fs.writeFileSync(moduleFile,js.outputFiles[0].contents)
fs.writeFileSync(path.join(dir,'profiles.json'),JSON.stringify({
 providers:{demo:{backend:'codex',model:'sim',baseURL:'https://example.invalid/v1',secret:'WORKER_DEMO_KEY'}},roles:{general:'合成'}
}))
api=await import(pathToFileURL(moduleFile).href)
assert.equal(path.dirname(api.state),dir)
function task(){
 const job=api.jobInput.parse({task:'演练',classification:'public',provider:'demo',approved_providers:['demo']})
 const r=api.create(randomUUID(),job,'demo',new Map())
 r.status='answered';r.result={answer:'第一轮已完成'}
 api.persist(r)
 return r
}
const lookup=(job_id,operation_id)=>api.deskAction({action:'local_message_receipt',job_id,operation_id})
const enqueue=(r,text,operation_id=randomUUID())=>api.deskAction({action:'worker_enqueue',job_id:r.id,message:text,operation_id,expected_version:api.read(r.id).event})

test('队列回执隔离任务和操作，断开后查询不写入，同文不同操作保留两份',async()=>{
 const r=task(),same='另一条完全相同的消息',op=randomUUID()
 const a=await enqueue(r,same,op)
 const b=await enqueue(r,same)
 assert.equal(a.job_id,r.id)
 assert.equal(a.operation_id,op)
 assert.equal(a.state,'queued')
 assert.equal(a.delivered,false)
 assert.equal(a.queued,true)
 assert.notEqual(a.message_id,b.message_id)
 assert.equal((await enqueue(r,same,op)).message_id,a.message_id)
 await assert.rejects(enqueue(r,'变更旧请求',op),/不一致/)
 const n=api.read(r.id).event
 api.closeStorage()
 assert.equal((await lookup(r.id,op)).message_id,a.message_id)
 assert.equal((await lookup(task().id,op)).state,'unknown')
 assert.equal((await lookup(r.id,randomUUID())).state,'unknown')
 assert.equal(api.read(r.id).event,n)
 api.removeMessage(r.id,a.message_id)
 assert.equal((await lookup(r.id,op)).state,'removed')
 assert.equal((await lookup(r.id,b.operation_id)).state,'queued')
})
test('终端直发重复请求只写一次，落盘之后的输入回执才确认为已送达',async()=>{
 const r=task()
 const view=new api.DeskSession(r.id,r.revision),keys=[]
 view.keys=data=>keys.push(data)
 const req={text:'继续',operation_id:randomUUID(),expected_version:r.event}
 const a=view.deliver(req)
 assert.equal(a.state,'claimed')
 assert.equal(a.operation_id,req.operation_id)
 assert.equal(a.messageId,a.message_id)
 assert.equal(a.delivered,false)
 assert.deepEqual(view.deliver(req),a)
 assert.throws(()=>view.deliver({...req,text:'另一个操作'}),/不一致/)
 await assert.rejects(enqueue(r,req.text,req.operation_id),/不一致/)
 const input=[{role:'user',content:req.text}]
 view.received(input)
 assert.equal((await lookup(r.id,req.operation_id)).state,'claimed')
 api.recordInteractions(r,input,[])
 api.persist(r)
 view.received(input)
 api.closeStorage()
 const ack=await lookup(r.id,req.operation_id)
 assert.equal(ack.message_id,a.message_id)
 assert.equal(ack.state,'accepted')
 assert.equal(ack.delivered,true)
 assert.equal(ack.queued,false)
 assert.equal(view.deliver(req).state,'accepted')
 assert.equal(keys.length,1)
 assert.equal(api.messages(r.id).length,0)
})
test('已持久化但投递现场丢失时标为待核对，同操作重查不再次发送',async()=>{
 const r=task(),view=new api.DeskSession(r.id,r.revision)
 let sent=0
 view.keys=()=>{sent++}
 const q={text:'保存现场',operation_id:randomUUID(),expected_version:r.event}
 const a=view.deliver(q)
 view.finish('uncertain')
 api.closeStorage()
 assert.equal((await lookup(r.id,q.operation_id)).state,'uncertain')
 assert.equal(view.deliver(q).state,'uncertain')
 assert.equal(sent,1)
 assert.throws(()=>view.deliver({...q,operation_id:randomUUID(),messageId:a.message_id,expected_version:api.read(r.id).event}),/待核对/)
 assert.equal(sent,1)
})
test('休眠唤醒绑定队首，拒收后新编号重发，旧操作不冒领新回执',async()=>{
 const r=task()
 r.status='sleeping'
 api.persist(r)
 const text='恢复工作',queued=await enqueue(r,text)
 assert.equal(api.read(r.id).status,'answered')
 const q={text,messageId:queued.message_id,operation_id:randomUUID(),expected_version:queued.version}
 assert.throws(()=>api.prepareDraft(r.id,{...q,expected_version:1}),/冲突/)
 assert.throws(()=>api.prepareDraft(r.id,{...q,messageId:randomUUID()}),/队首/)
 const unclaimed=api.prepareDraft(r.id,{...q,operation_id:'stopped-before-claim'})
 const receipt=api.prepareDraft(r.id,q)
 assert.equal(receipt.fresh,true)
 assert.equal(receipt.message_id,queued.message_id)
 assert.equal(api.prepareDraft(r.id,q).fresh,false)
 const first=api.claimMessage(r.id,0,receipt.version,receipt.delivery_id)
 assert.notEqual(unclaimed.delivery_id,first.delivery_id)
 assert.equal((await lookup(r.id,'stopped-before-claim')).state,'queued')
 assert.equal((await lookup(r.id,q.operation_id)).delivery_id,first.delivery_id)
 api.settleMessage(r.id,first.delivery_id,'rejected')
 const retry={...q,operation_id:randomUUID(),expected_version:api.read(r.id).event}
 const fresh=api.prepareDraft(r.id,retry)
 assert.equal(fresh.fresh,true)
 const second=api.claimMessage(r.id,0,fresh.version,fresh.delivery_id)
 assert.equal((await lookup(r.id,'stopped-before-claim')).delivered,false)
 assert.equal((await lookup(r.id,retry.operation_id)).state,'claimed')
 api.settleMessage(r.id,second.delivery_id,'accepted')
 const old=await lookup(r.id,q.operation_id)
 assert.equal(old.state,'rejected')
 assert.equal(old.delivery_id,first.delivery_id)
 assert.equal((await lookup(r.id,retry.operation_id)).delivery_id,second.delivery_id)
 assert.equal((await lookup(r.id,queued.operation_id)).state,'accepted')
 assert.equal(api.prepareDraft(r.id,q).fresh,false)
 assert.equal(api.messages(r.id).length,0)
})
