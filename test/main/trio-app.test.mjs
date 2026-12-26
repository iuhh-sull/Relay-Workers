// Run hand-written fixture variants only. Live worker code stays in Box.
import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,dirname} from 'node:path'
import {files,newContract,solution} from '../qa/pair-app.mjs'
import {prompt,sample,checks} from '../qa/trio-app.mjs'

const initial=files['shared/contract.json']
const revised=newContract()

function audit(t,contract,source){
 const cwd=mkdtempSync(join(tmpdir(),'relay-audit-'))
 t.after(()=>rmSync(cwd,{recursive:true,force:true,maxRetries:4}))
 const cases=JSON.stringify(JSON.parse(sample(contract)).reverse())
 const artifacts={...source,'shared/contract.json':contract,'qa/cases.json':cases,...checks(contract,cases)}
 for(const [name,body] of Object.entries(artifacts)){
  mkdirSync(dirname(join(cwd,name)),{recursive:true})
  writeFileSync(join(cwd,name),body)
 }
 const result=spawnSync(process.platform==='win32'?'python':'python3',['-B','audit.py'],{
  cwd,windowsHide:true,timeout:15000,encoding:'utf8',
  env:{...process.env,PYTHONNOUSERSITE:'1',PYTHONOPTIMIZE:'0',PYTHONUTF8:'1'}
 })
 if(result.error)throw result.error
 if(result.status!==0){
  assert.match(result.stderr,/AssertionError|CalledProcessError/)
  return 'failed'
 }
 return result.stdout.trim()
}

test('independent tester reads the contract, not a supplied answer or revised keys',()=>{
 for(const contract of [initial,revised]){
  assert.match(prompt(contract),/shared\/contract\.json/)
  assert.match(prompt(contract),/qa\/cases\.json/)
  const cases=JSON.parse(sample(contract))
  assert.equal(cases.length,contract===initial?3:6)
  for(const row of cases)assert.ok(!prompt(contract).includes(JSON.stringify(row.ids)))
 }
 for(const key of Object.values(JSON.parse(revised)).slice(1))assert.ok(!prompt(revised).includes(key))
 assert.throws(()=>sample('{}'))
 assert.throws(()=>checks(revised,sample(newContract())))
 assert.throws(()=>checks(initial,sample(revised)))
})

test('independent tester vectors require all intersections, exact keys, types and ordered IDs',()=>{
 const change=modify=>{
  const cases=JSON.parse(sample(revised))
  modify(cases)
  assert.throws(()=>checks(revised,JSON.stringify(cases)))
 }
 change(v=>v.pop())
 change(v=>v[0]=v[1])
 change(v=>v[0].ids.reverse())
 change(v=>v[0].ids[0]=String(v[0].ids[0]))
 change(v=>v[0].extra='script')
 change(v=>v.find(x=>x.highOnly).query[JSON.parse(revised).highKey]=1)
 change(v=>v.find(x=>x.state==='done'&&x.highOnly).ids=[])
 assert.throws(()=>checks(revised,'{}'))
 assert.throws(()=>checks(revised,'[]\nconsole.log(123)'))
})

test('approved vectors can be reordered, use the actual query, response and render for both versions',t=>{
 for(const contract of [initial,revised])assert.equal(audit(t,contract,solution(contract)),'AUDIT_OK')
})

test('independent vectors catch a wrong query, dropped filter or stale rendered count',t=>{
 const good=solution(revised),api='api/tasks.py',web='web/tasks.mjs'
 assert.equal(audit(t,revised,{...good,[web]:good[web].replace('if(highOnly)','if(false)')}),'failed')
 assert.equal(audit(t,revised,{...good,[api]:good[api].replace('== "1"','== "2"')}),'failed')
 assert.equal(audit(t,revised,{...good,[web]:good[web].replace('count.textContent=','// count.textContent=')}),'failed')
})
