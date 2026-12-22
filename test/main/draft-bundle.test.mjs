import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {createHash,randomUUID} from 'node:crypto'
import {desk,mcp,sandbox} from '../demo/helpers.mjs'

const draft={task:'Review the selected files',provider:'xingchi',approved_providers:['xingchi'],
 classification:'approved-copy',workspace:'isolated-copy'}
const digest=value=>createHash('sha256').update(value).digest('hex')
const sample='print(42)\n'
const file=(file='main.py',value=sample,relative_path='app/main.py')=>({file,relative_path,value})
const stamp=d=>({job_id:d.job_id,revision:d.revision,expected_version:d.event,operation_id:randomUUID()})
async function fixture(t){
 const env=sandbox(t),app=await desk(t,env,false),call=await mcp(t,env,app.server)
 const {base,post}=app
 const home=await fetch(base)
 const cookie=home.headers.get('set-cookie').split(';')[0]
 const bind=async(q,rows=[file()],expected=200)=>{
  const files=rows.map(({file,relative_path,value})=>({file,relative_path,sha256:digest(value),bytes:Buffer.byteLength(value)}))
  const head=Buffer.from(JSON.stringify({...q,files})),size=Buffer.alloc(4)
  size.writeUInt32BE(head.length)
  const body=Buffer.concat([size,head,...rows.map(r=>Buffer.from(r.value))])
  const response=await fetch(base+'bind',{method:'POST',body,headers:{cookie,origin:new URL(base).origin,'Content-Type':'application/octet-stream'}})
  const result=await response.json()
  assert.equal(response.status,expected,result.error)
  return result
 }
 const detail=id=>post('detail',{id})
 const create=async overrides=>detail((await call('worker_spawn',{...draft,...overrides})).job_id)
 return {...app,env,bind,call,detail,create}
}
test('MCP 未指定工具的草稿可补绑只读副本，版本、回执、项目包与重启后的预览一致',async t=>{
 const {env,post,call,create,bind,state,detail,stop}=await fixture(t)
 const d=await create({project_id:'world3d'})
 assert.equal(d.can_bind,true)
 const id=d.job_id
 const first=fs.readFileSync(path.join(state,'jobs',id,'snapshot.json'))
 const q=stamp(d),receipt=await bind(q)
 assert.equal(receipt.job_id,id)
 assert.equal(receipt.bundle,'world3d')
 assert.deepEqual(receipt.files,[{file:'app/main.py',sha256:digest(sample)}])
 assert.deepEqual(await bind(q),receipt)
 await bind(q,[file('main.py','print(43)')],400)
 await bind({...q,operation_id:randomUUID()},undefined,400)
 const after=await detail(id)
 assert.equal(after.can_bind,false)
 assert.equal(after.revision,d.revision+1)
 assert.equal(after.event,d.event+1)
 assert.equal(after.status,'awaiting_confirmation')
 assert.equal(after.level,'read')
 assert.equal(after.usage.turns,0)
 assert.equal(after.bundle,receipt.bundle)
 assert.equal(after.inputs[0].sha256,digest(sample))
 assert.match(after.preview,/app\/main.py/)
 assert.deepEqual(fs.readFileSync(path.join(state,'jobs',id,'snapshot.json')),first)
 assert.equal(fs.readFileSync(path.join(state,'inbox',receipt.bundle,'app/main.py'),'utf8'),sample)
 assert.deepEqual((await post('list')).jobs.map(x=>x.id),[id])
 assert.ok((await call('worker_list')).bundles.includes(receipt.bundle))
 await post('confirm',{id,expected_version:d.event,revision:d.revision},400)
 const preview=await post('action',{action:'local_task_scope',job_id:id,expected_version:after.event,
  revision:after.revision,op:'preview',file:'app/main.py',sha256:digest(sample)})
 assert.equal(preview.text,sample)
 await stop()
 const restarted=await desk(t,env,false)
 assert.deepEqual((await restarted.post('detail',{id})).inputs,after.inputs)
})
test('补绑复用上传隐私检查和助手权限上限，不接受越权路径、旧版本及已有材料替换',async t=>{
 const {create,bind,state,detail,post}=await fixture(t)
 const d=await create({tools:['filesystem','shell']})
 const q=stamp(d)
 await bind({...q,expected_version:q.expected_version+1},undefined,400)
 await bind({...q,path:'/work'},undefined,400)
 await bind(q,[file('main.py',sample,'../main.py')],400)
 const pending=await bind(q,[file('main.py','person@example.org')])
 assert.equal(pending.job_id,undefined)
 assert.equal(pending.copy_review.items[0].reason,'identity')
 const {proof,expires}=pending.copy_review
 await bind({...q,copy_choice:{proof,expires,include:[0]}},[file('main.py','changed@example.org')],400)
 await bind(q,[file(),file()],400)
 assert.deepEqual((await detail(d.job_id)).inputs,[])
 const existing=path.join(state,'inbox','busy')
 fs.mkdirSync(existing,{recursive:true})
 fs.writeFileSync(path.join(existing,'old.txt'),'prior')
 await bind({...q,bundle:'busy'},undefined,400)
 assert.equal(fs.readFileSync(path.join(existing,'old.txt'),'utf8'),'prior')
 const policy={max_access:'read',providers:['xingchi'],allow_whole_bundle:false,public_search:false}
 const save=(expectedVersion,policy)=>post('action',{action:'local_assistant_ceiling',op:'save',assistant_id:'default',expectedVersion,operationId:randomUUID(),policy})
 await save(0,policy)
 await bind(q,undefined,400)
 await save(1,null)
 const result=await bind({...q,bundle:'mycopy'})
 assert.equal(result.bundle,'mycopy')
 assert.equal((await detail(d.job_id)).level,'exec')
 const created=await post('new',{task:'Public review',provider:'xingchi',access:'read',
  files:[{file:'main.py',data:Buffer.from(sample).toString('base64')}]})
 const other=await detail(created.id)
 assert.equal(other.can_bind,false)
 await bind(stamp(other),undefined,400)
})
test('拒绝给纯文字任务补绑，保留脱敏后的项目副本及哈希',async t=>{
 const {create,bind,detail,state}=await fixture(t)
 const text=await create({workspace:'text',classification:'public'})
 assert.equal(text.can_bind,false)
 await bind(stamp(text),undefined,400)
 const d=await create({tools:['filesystem'],file_access:'write'})
 const receipt=await bind({...stamp(d),mask_identity:true},[file('main.py','person@example.org')])
 const copy=fs.readFileSync(path.join(state,'inbox',receipt.bundle,'app/main.py'),'utf8')
 assert.doesNotMatch(copy,/person@example.org/)
 assert.equal(receipt.files[0].sha256,digest(copy))
 assert.equal((await detail(d.job_id)).level,'write')
})
