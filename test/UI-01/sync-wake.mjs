import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {ptyFixture,until} from './pty-fixture.mjs'

for(const closed of [false,true])test(closed?
 '保存结束后直接同步并按 Enter 继续，保留原编号、已有成果和新增文件':
 '休眠期间同步新增文件，官方 CLI 唤醒后读取原任务、保留同名成果',{timeout:38000},async t=>{
 const idle={name:'short-idle',setup(b){
  b.onLoad({filter:/\/src\/context\/continuity\.ts$/},args=>({loader:'ts',
   contents:fs.readFileSync(args.path,'utf8').replace('idle_minutes*60000','1200')}))
 }}
 const run=cmd=>({type:'custom_tool_call',name:'exec',namespace:'functions',status:'completed',
  id:'ctc_'+randomUUID(),call_id:'call_'+randomUUID(),input:'text(await tools.exec_command('+JSON.stringify({cmd})+'))'})
 const write=run('printf "WORKER_RESULT\\n" > keep.txt')
 const read=run('cat original.txt keep.txt fresh.txt')
 let receipt
 const f=await ptyFixture(t,false,async(n,answer,body)=>{
  if(n===1)return answer('',write)
  if(n===3)return answer('',read)
  if(n===4)receipt=body.input.find(x=>x.type==='custom_tool_call_output'&&x.call_id===read.call_id)?.output
  return answer('REPLY_NO_'+n)
 },closed?[]:[idle],2)
 const folder=fs.mkdtempSync(path.join(import.meta.dirname,'project-sleep-'))
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
 const host=(name,content)=>fs.writeFileSync(path.join(folder,name),content+'\n')
 host('original.txt','ORIGINAL_COPY')
 const provider='fixture',bundle='sleep-copy'
 const {destination}=f.api.localWorkspace({op:'list'}).sites.find(x=>x.provider===provider)
 f.api.localWorkspace({op:'save',provider,bundle,folder,access:'exec',mode:'auto',destination,
  expected_version:0,operation_id:randomUUID()})
 const {job}=f.api.projectIntent({bundle,task:'Create a result file',timeout:90})
 const files=f.api.inputs(job),r=f.api.create(randomUUID(),job,provider,files)
 f.track(r.id)
 assert.equal(f.api.requestAutoStart(r,files),true)
 let page
 try{
  const phase=closed?'completed':'sleeping'
  if(closed){
   await until(()=>f.record().status==='answered',11000)
   f.api.requestStop(r.id,'finish',f.record().event)
  }
  await until(()=>f.record().status===phase&&!f.record().pid,13500,'未保存副本')
  const pid=f.pid()
  assert.equal(f.requests.length,2)
  assert.equal(fs.readFileSync(path.join(f.work,'keep.txt'),'utf8'),'WORKER_RESULT\n')
  // The Linux fixture reuses its empty image folder. Discard the old copy to
  // prove the second CLI gets both files from the sealed checkpoint.
  for(const leaf of ['keep.txt','original.txt'])fs.unlinkSync(path.join(f.work,leaf))
  host('original.txt','HOST_MODIFIED')
  host('keep.txt','HOST_CONFLICT')
  host('fresh.txt','FRESH_OFFLINE')
  ;({page}=await f.open('休眠期间同步'))
  const pending=page.waitForResponse(res=>res.url()===f.base+'action'&&res.request().postDataJSON().action==='local_workspace_sync')
  await page.locator('[data-do=syncWorkspace]:visible').first().click()
  const response=await pending
  assert.ok(response.ok(),await response.text())
  const sync=await response.json()
  assert.equal(sync.state,'done')
  assert.equal(sync.added,1)
  assert.deepEqual(sync.conflicts,['keep.txt'])
  assert.equal(f.record().status,phase)
  assert.equal(f.api.readCheckpoint(r.id).record.context.workspaceLayers.length,1)
  assert.equal(f.requests.length,2)
  await page.click('#tabs [data-arg=chat]')
  await page.locator('#send').filter({hasText:'唤醒并发送'}).waitFor({timeout:4500})
  await page.fill('#message','Read the three files')
  await page.press('#message','Enter')
  await until(()=>f.record().reply===2,11000,'唤醒后未获得答复')
  assert.notEqual(f.pid(2),pid)
  assert.equal(f.record().id,r.id)
  assert.equal(f.requests.length,4)
  assert.ok(receipt)
  assert.match(JSON.stringify(receipt),/ORIGINAL_COPY.*WORKER_RESULT.*FRESH_OFFLINE/)
  assert.equal(fs.readFileSync(path.join(folder,'keep.txt'),'utf8'),'HOST_CONFLICT\n')
  assert.deepEqual(f.errors,[])
 }catch(error){
  const d=f.record()
  t.diagnostic(JSON.stringify({status:d.status,error:d.error,activity:d.activity.slice(-5),requests:f.requests.length,
    errors:f.errors,notice:await page?.innerText('#notice'),receipt}))
  throw error
 }
})
