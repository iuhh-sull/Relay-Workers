import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {sandbox,desk,mcp} from '../demo/helpers.mjs'
const fresh=expectedVersion=>({expectedVersion,operationId:randomUUID()})
const skill=(name,enabled=true)=>({enabled,text:'---\nname: '+name+'\ndescription: Test the selection\n---\n\nOnly load this skill on demand.\n'})
const documents={schema:'relay-instructions/1',agents:{enabled:true,text:'Always keep a changelog.'},
 skills:[skill('test-review'),skill('project-rules',false)]}
async function fixture(t){
 const env=sandbox(t),app=await desk(t,env,false),call=await mcp(t,env,app.server)
 const op=(op,fields={},status)=>app.post('action',{action:'local_instruction_profile',op,...fields},status)
 const get=await op('get')
 const {provider,destination}=get.available.find(s=>s.provider==='xingchi')
 const sites=[{provider,destination}]
 const spawn=async(extra={})=>{
  const receipt=await call('worker_spawn',{provider,approved_providers:[provider],task:'Review my notes',classification:'public',...extra})
  const detail=await app.post('detail',{id:receipt.job_id})
  return {receipt,detail}
 }
 return {...app,env,call,op,spawn,sites}
}
test('助手说明隔离、按需技能、站点约束、不可变快照与重启后的迁移',async t=>{
 const {op,sites,spawn,call,post,state,env,stop}=await fixture(t)
 const save={sites,documents,...fresh(0)}
 assert.equal((await op('save',save)).version,1)
 assert.equal((await op('save',save)).version,1)
 const {receipt,detail}=await spawn()
 assert.equal(detail.preview.split(documents.agents.text).length,2)
 assert.match(detail.preview,/Available skills: test-review/)
 assert.doesNotMatch(detail.preview,/Only load|project-rules|\$test-review/)
 assert.deepEqual(receipt.instruction_profile,{version:1,agents:true,skills:['test-review']})
 assert.doesNotMatch(JSON.stringify(receipt),/Always keep|Only load/)
 const other=(await op('get')).available.find(p=>p.provider!=='xingchi').provider
 const alternate=await spawn({provider:other,approved_providers:[other]})
 assert.equal(alternate.detail.instruction_profile,undefined)
 await post('action',{action:'assistant_create',assistant_id:'second',values:{},...fresh(0)})
 assert.equal((await spawn({assistant_id:'second'})).receipt.instruction_profile,undefined)
 const transfer=await op('preview',{documents})
 assert.deepEqual(transfer.ids,['test-review','project-rules'])
 assert.equal(transfer.sites,undefined)
 await op('save',{assistant_id:'second',sites:[],documents:transfer.documents,...fresh(0)})
 assert.equal((await spawn({assistant_id:'second'})).receipt.instruction_profile,undefined)
 await op('save',{assistant_id:'second',sites,documents:transfer.documents,...fresh(1)})
 assert.match((await spawn({assistant_id:'second'})).detail.preview,/Always keep/)
 await op('save',{...save,...fresh(1),sites:[]})
 assert.equal((await spawn()).detail.instruction_profile,undefined)
 assert.match((await post('detail',{id:receipt.job_id})).preview,/Always keep/)
 await stop()
 for(const name of fs.readdirSync(state).filter(name=>name.includes('.sqlite')))
  assert.ok(!fs.readFileSync(path.join(state,name)).includes(documents.agents.text))
 const restarted=await desk(t,env,false)
 const copy=await restarted.post('action',{action:'local_instruction_profile',op:'get',assistant_id:'second'})
 assert.deepEqual(copy.documents,documents)
 assert.equal(copy.version,2)
})
test('导入拒绝未知字段、路径、凭据样式、重复技能、无效文本和无效版本',async t=>{
 const {op,sites}=await fixture(t)
 for(const value of [
  {...documents,schema:'relay-instructions/2'}, {...documents,sites}, {...documents,access:'exec'},
  {...documents,skills:[skill('test-review'),skill('test-review')]}, {...documents,skills:[skill('../escape')]},
  {...documents,skills:[{...skill('ok'),scripts:['not-allowed']}]}, {...documents,skills:[skill('a--b')]},
  {...documents,skills:[{enabled:true,text:'---\nname: demo\nname: two\ndescription: test\n---\ncontent'}]},
  {...documents,skills:[{enabled:true,text:'---\nname: demo\ndescription: &test words\nscope: *test\n---\ncontent'}]},
  ...['', 'bad\u0000text','test@example.org','a'.repeat(32769)].map(text=>({...documents,agents:{enabled:true,text}}))
 ])await op('preview',{documents:value},400)
 await op('save',{sites,documents,...fresh(2)},400)
 await op('save',{sites:[{...sites[0],destination:'0'.repeat(64)}],documents,...fresh(0)},400)
 assert.equal((await op('get')).version,0)
})
