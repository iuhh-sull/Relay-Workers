// Only deterministic locally authored solution variants are executed here.
// Outputs from live workers must instead be checked in an isolated Box.
import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,dirname} from 'node:path'
import {files,prompts,extra,newContract,solution,checks} from '../qa/pair-app.mjs'

const path='shared/contract.json'
function verify(t,contract,sources){
 const cwd=mkdtempSync(join(tmpdir(),'relay-pair-check-'))
 t.after(()=>rmSync(cwd,{recursive:true,force:true,maxRetries:4}))
 for(const [name,body] of Object.entries({...sources,[path]:contract,...checks(contract)})){
  mkdirSync(dirname(join(cwd,name)),{recursive:true})
  writeFileSync(join(cwd,name),body)
 }
 const exec=(cmd,args)=>spawnSync(cmd,args,{cwd,windowsHide:true,timeout:15000,encoding:'utf8',
   env:{...process.env,PYTHONNOUSERSITE:'1',PYTHONOPTIMIZE:'0',PYTHONUTF8:'1'}})
 const api=exec(process.platform==='win32'?'python':'python3',['-B','verify.py'])
 if(api.error)throw api.error
 if(api.status!==0){
  if(/KeyError: 'state'/.test(api.stderr))return 'stale query lookup'
  assert.match(api.stderr,/AssertionError/)
  return 'api'
 }
 const web=exec(process.execPath,['verify.mjs'])
 if(web.error)throw web.error
 if(web.status!==0){
  assert.match(web.stderr,/AssertionError/)
  return 'web'
 }
 return web.stdout.trim()
}

test('pair fixture keeps the answer, hidden tests and random second contract out of initial files and prompts',()=>{
 assert.deepEqual(Object.keys(files).sort(),['api/tasks.py',path,'web/tasks.mjs'])
 const contract=newContract()
 const {stateKey,highKey,rowsKey,countKey}=JSON.parse(contract)
 assert.notEqual(contract,newContract())
 for(const key of [stateKey,highKey,rowsKey,countKey]){
  assert.equal(JSON.stringify({prompts,extra,files}).includes(key),false)
 }
 assert.throws(()=>checks('{}'),/invalid task contract/)
 assert.throws(()=>solution(contract.replace(highKey,'unexpected')),/invalid task contract/)
})

test('pair v1 and v2 pass JS query → Python result → text nodes',t=>{
 for(const contract of [files[path],newContract()]){
  assert.equal(verify(t,contract,solution(contract)),'PAIR_OK')
 }
})

test('pair rejects stale frontend, backend or both even when they agree with each other',t=>{
 const contract=newContract()
 const stale=solution(),next=solution(contract)
 assert.equal(verify(t,contract,stale),'api')
 assert.equal(verify(t,contract,{...next,'api/tasks.py':stale['api/tasks.py']}),'stale query lookup')
 assert.equal(verify(t,contract,{...next,'web/tasks.mjs':stale['web/tasks.mjs']}),'api')
})

test('pair detects dropped high-priority filter or stale DOM count',t=>{
 const contract=newContract()
 const good=solution(contract)
 assert.equal(verify(t,contract,{...good,'api/tasks.py':good['api/tasks.py'].replace('== "1"','== "2"')}),'api')
 assert.equal(verify(t,contract,{...good,'web/tasks.mjs':good['web/tasks.mjs'].replace('count.textContent=','// count.textContent=')}),'web')
})
