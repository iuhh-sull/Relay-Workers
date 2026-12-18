// Optional cross-release integration. Only the Linux launcher and synthetic
// upstream are substituted in a private copy of the archived Windows bundle.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import {unzipSync} from 'fflate'
import {ptyFixture,until} from './pty-fixture.mjs'

const release=['2.2.6','2.2.7','2.3.0'].includes(process.env.RELAY_UPGRADE_FROM)?process.env.RELAY_UPGRADE_FROM:'2.2.3'
const archive='dist/Relay-Workers-'+release+'.zip'
const prior=release==='2.3.0'
 ?{protocol:40,sha256:'cf9607f5b7a7de1e6d69d4c191585f9de8c62240936bbd0e1114712d8cd15c63'}
 :release==='2.2.7'
 ?{protocol:39,sha256:'5b91ac641a94292965eeb72d21487974c6b313681ea817856c3beab15d50e670'}
 :release==='2.2.6'
 ?{protocol:38,sha256:'28e85c4ca56b40916dcf146891c0ae436cdf20ac2ba4becf69aa3fb2be8385f5'}
 :{protocol:37,sha256:'866d3e6fbcc872880490df57c2632302062ec8ffe1f9368e0084e961ff584ff5'}
const localFetch=fetch
async function oldDesk(ctx,control){
 const {root,work,env,api,answer,model,origin,track}=ctx
 const zip=fs.readFileSync(archive)
 assert.equal(createHash('sha256').update(zip).digest('hex'),prior.sha256)
 const files=unzipSync(zip),key=Object.keys(files).find(k=>k.endsWith('/relay-workers/server.mjs'))
 const original=Buffer.from(files[key]).toString()
 const start=original.indexOf('(!process.env.SystemRoot||process.platform!=="win32")',original.indexOf('dropping=!1;noise=0'))
 const end=original.indexOf('this.child.on("error"',start)
 assert.ok(start>0&&end>start&&end-start<900)
 const args=['-I','-B',path.join(env.TMPDIR,'bridge.py')]
 const adapted=original.slice(0,start)+'this.child=fixtureSpawn("/usr/bin/python3",'+JSON.stringify(args)+','+
   JSON.stringify({cwd:work,env,stdio:'pipe'})+'),'+original.slice(end)
 const code=adapted.replace(/this\.child\.kill\(\);let t=\w+\(this\.exe,.*?t\.unref\(\)/,'this.child.stdin.end()')
  .replace(/"local-test":await \w+\(t\.secret\)/,'"local-test":"offline-fixture"')
 assert.ok(!code.includes('this.child.kill()')&&code.includes('"offline-fixture"'))
 const block=path.join(root,'hold'),count=path.join(root,'calls')
 fs.writeFileSync(block,'')
 const mock=`
 import {spawn as fixtureSpawn} from 'node:child_process'
 import fixtureFs from 'node:fs'
 import {randomUUID as fixtureId} from 'node:crypto'
 globalThis.fetch=async(url,init)=>{
  const quote=JSON.stringify,randomUUID=fixtureId,model=${JSON.stringify(model)}
  ${answer.toString()}
  const origin=${JSON.stringify(origin)}
  if(String(url)===origin+'/models')return Response.json({data:[{id:model,object:'model'}],object:'list'})
  if(String(url)!==origin+'/responses')throw Error('Not a fixture endpoint')
  if(JSON.parse(init.body).text?.format?.schema?.properties?.title)return answer('{"title":"Old"}')
  fixtureFs.appendFileSync(${JSON.stringify(count)},'x')
  while(fixtureFs.existsSync(${JSON.stringify(block)})&&!init.signal?.aborted)await new Promise(done=>setTimeout(done,40))
  return answer('ORIGINAL_REPLY')
 }
 `
 const entry=path.join(root,'old-server.mjs')
 fs.writeFileSync(entry,mock+code)
 const marker=path.join(api.state,'desk.json')
 const old=spawn(process.execPath,[entry,'desk'],{cwd:root,env:{...env,LOCALAPPDATA:root},stdio:['ignore','ignore','inherit']})
 const exited=once(old,'exit')
 const stop=async()=>{if(old.exitCode===null)old.kill();await exited}
 try{
  await until(()=>fs.existsSync(marker),7000,'旧工作台未启动')
  const desk=JSON.parse(fs.readFileSync(marker))
  assert.equal(desk.pid,old.pid)
  assert.equal(desk.protocol,prior.protocol)
  const base='http://127.0.0.1:'+desk.port+'/w/'+desk.instance+'/'
  const page=await localFetch(base)
  const cookie=page.headers.get('set-cookie').split(';')[0]
  await page.arrayBuffer()
  const post=async(route,q)=>{
   const res=await localFetch(base+route,{method:'POST',headers:{origin:new URL(base).origin,cookie,'content-type':'application/json'},body:JSON.stringify(q)})
   const data=await res.json()
   assert.equal(res.status,200,JSON.stringify(data))
   return data
  }
  const folder=fs.mkdtempSync(path.join(import.meta.dirname,'upgrade-project-'))
  control.folder=folder
  fs.writeFileSync(path.join(folder,'one.txt'),'OLD COPY')
  fs.writeFileSync(path.join(folder,'two.txt'),'OTHER FILE')
  const provider='fixture',bundle='auto-project'
  const {destination}=(await post('action',{action:'local_workspace',op:'list'})).sites.find(x=>x.provider===provider)
  const settings={action:'local_workspace',op:'save',bundle,folder,provider,destination,mode:'auto',access:'read'}
  const item=await post('action',{...settings,task:'Review original numbers',expected_version:0,operation_id:randomUUID()})
  const id=item.job_id
  track(id)
  await post('confirm',{id,expected_version:item.event,revision:item.revision})
  await until(()=>fs.existsSync(count),11000,'旧 CLI 未收到任务')
  fs.writeFileSync(path.join(folder,'one.txt'),'HOST CHANGED')
  await post('action',{...settings,ignore:'one.txt',expected_version:1,operation_id:randomUUID()})
  Object.assign(control,{release:()=>fs.rmSync(block),calls:()=>fs.readFileSync(count,'utf8'),folder,id,old:old.pid,settings})
  return stop
 }catch(e){await stop();throw e}
}

test(release+' 运行中旧任务改过项目设置，等待答复后自动切换，只投递一次',{timeout:35000,skip:!fs.existsSync(archive)},async t=>{
 const legacy={}
 t.after(()=>{if(legacy.folder)fs.rmSync(legacy.folder,{recursive:true,force:true})})
 const f=await ptyFixture(t,false,undefined,[],2,ctx=>oldDesk(ctx,legacy))
 const {id,old}=legacy
 const before=f.record()
 try{
  assert.equal(before.status,'running')
  assert.equal(before.pid,old)
  const {page}=await f.open('旧任务')
  await page.locator('#banner').filter({hasText:'发消息时自动切到新版'}).waitFor()
  await page.selectOption('#language','en')
  await page.locator('#banner').filter({hasText:'Your next message switches'}).waitFor()
  await page.click('#tabs [data-arg=chat]')
  await page.fill('#message','Withdraw this message')
  await page.locator('#send').filter({hasText:'Switch and send'}).click()
  const withdrawn=await until(()=>f.api.messages(id)[0])
  assert.equal(withdrawn.upgrading,true)
  f.api.removeMessage(id,withdrawn.id,f.record().event,randomUUID())
  await until(()=>!f.api.store().db.prepare("SELECT 1 FROM meta WHERE key GLOB 'upgrade:send:*'").get())
  const operation=randomUUID()
  const result=await f.api.followProject(id,'Continue the old project',operation,f.record().event)
  assert.equal(result.panel,f.base+'#'+id)
  assert.equal(result.upgrade_pending,true)
  assert.match(result.workspace_notice,/原副本/)
  assert.equal(f.api.messageReceipt(id,operation).state,'queued')
  assert.equal(f.record().pid,old)
  assert.equal(f.requests.length,0)
  legacy.release()
  await until(()=>f.record().reply===2&&f.record().status==='answered',13000,'新版没有收到答复')
  const after=f.record()
  assert.equal(after.id,id)
  assert.equal(after.pid,process.pid)
  assert.equal(after.context.deadline,before.context.deadline)
  assert.equal(after.job.timeout,before.job.timeout)
  assert.equal(after.staged,before.staged)
  assert.equal(legacy.calls(),'x')
  assert.equal(f.requests.length,1)
  assert.match(f.requests[0],/Continue the old project/)
  assert.doesNotMatch(f.requests[0],/Withdraw this message/)
  assert.equal(f.api.messageReceipt(id,operation).state,'accepted')
  assert.equal(f.api.messages(id).length,0)
  assert.equal(fs.readFileSync(path.join(f.work,'one.txt'),'utf8'),'OLD COPY')
  assert.equal(fs.readFileSync(path.join(legacy.folder,'one.txt'),'utf8'),'HOST CHANGED')
  assert.deepEqual(f.errors,[])
 }catch(e){
  const d=f.record()
  t.diagnostic(JSON.stringify({status:d.status,reply:d.reply,pid:d.pid,activity:d.activity.slice(-6),queue:f.api.messages(id),error:d.error,errors:f.errors}))
  throw e
 }
})
