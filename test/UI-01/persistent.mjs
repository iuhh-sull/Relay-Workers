import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {ptyFixture,until} from './pty-fixture.mjs'

test('持久开发按已授权阶段推进，副本和原编号不变，完成后停止', {timeout:36000}, async t=>{
 const f=await ptyFixture(t,false,async(n,answer)=>answer('Step '+n+'\n'+(n===2?'[RELAY_CONTINUE]':'[RELAY_DONE]')))
 const folder=fs.mkdtempSync(path.join(import.meta.dirname,'project-stage-'))
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
 fs.writeFileSync(path.join(folder,'base.txt'),'seed')
 const provider='fixture',bundle='persistent'
 const {destination}=f.api.localWorkspace({op:'list'}).sites.find(x=>x.provider===provider)
 f.api.localWorkspace({op:'save',provider,bundle,folder,access:'write',mode:'auto',destination,expected_version:0,operation_id:randomUUID()})
 const {job}=f.api.projectIntent({bundle,task:'Read project',persistent:{stages:['Write the report'],max_advances:3},timeout:90})
 const files=f.api.inputs(job),r=f.api.create(randomUUID(),job,provider,files)
 f.track(r.id)
 assert.equal(f.api.requestAutoStart(r,files),true)
 try{
  await until(()=>f.requests.length===3&&f.record().status==='answered',21000,'持久阶段未接续')
  assert.match(f.requests[0],/RELAY_DONE/)
  assert.match(f.requests[1],/Write the report/)
  assert.match(f.requests[2],/remaining work/)
  assert.equal(f.record().reply,3)
  assert.equal(f.record().staged,r.staged)
  await new Promise(resolve=>setTimeout(resolve,2400))
  assert.equal(f.requests.length,3)
  assert.equal(f.api.messages(r.id).length,0)
 }catch(e){
  t.diagnostic(JSON.stringify({requests:f.requests.map(x=>x.slice(-145)),status:f.record().status,error:f.record().error,events:f.record().activity}))
  throw e
 }
})
