import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {fixture,sha} from '../qa/fixture.mjs'

test('任务详情只解密索引，按需预览校验当前范围、文件摘要和分块，兼容旧快照',async t=>{
 const f=await fixture(`
  export {describe} from './src/application/workbench.js'
  export {localScope} from './src/application/scope.js'
 `)
 t.after(f.close)
 const a=f.api
 const job=a.jobInput.parse({provider:'demo',approved_providers:['demo'],classification:'approved-copy',
  workspace:'isolated-copy',tools:['filesystem'],file_access:'read',task:'检查输入'})
 const data=Buffer.from('已授权文件'),other=Buffer.from('另一个文件')
 // A streamed entry selects the large snapshot format without bulky test data.
 const stream={length:data.length,sha256:sha(data),text:true,*chunks(){yield data}}
 const r=a.create(randomUUID(),job,'demo',new Map([['other.md',other],['sample.md',stream]]))
 const vault=a.store().vault,open=vault.openBytes.bind(vault),seen=[]
 vault.openBytes=(key,value)=>{
  if(key.startsWith('snapshot:'+r.id+':v2:'))seen.push(key.split(r.staged)[1])
  return open(key,value)
 }
 const preview=(r,file,sha256)=>a.localScope({op:'preview',job_id:r.id,revision:r.revision,expected_version:r.event,file,sha256})
 const detail=a.describe(r.id,false)
 assert.deepEqual(detail.inputs.map(i=>[i.file,i.sha256,i.text]),[['other.md',sha(other),true],['sample.md',sha(data),true]])
 assert.deepEqual(seen.splice(0),[''])
 assert.throws(()=>preview(r,'sample.md',sha(other)),/摘要/)
 assert.deepEqual(seen.splice(0),[''])
 assert.equal(preview(r,'sample.md',sha(data)).text,data.toString())
 assert.deepEqual(seen.splice(0),['',':1:0'])
 a.localScope({op:'narrow',job_id:r.id,revision:r.revision,expected_version:r.event,
  operation_id:randomUUID(),files:[1],level:'read',search:false})
 const reduced=a.read(r.id)
 assert.throws(()=>preview(r,'sample.md',sha(data)),/变化/)
 assert.throws(()=>preview(reduced,'other.md',sha(other)),/范围/)
 assert.deepEqual(a.describe(r.id,false).inputs,[detail.inputs[1]])
 const file=path.join(a.dir(r.id),'snapshot.json'),packed=fs.readFileSync(file)
 packed[packed.length-1]^=1
 fs.writeFileSync(file,packed)
 assert.throws(()=>preview(reduced,'sample.md',sha(data)),/认证/)
 packed[12]^=1
 fs.writeFileSync(file,packed)
 assert.throws(()=>a.describe(r.id,false),/认证/)
 const small=a.create(randomUUID(),job,'demo',new Map([['sample.md',data]]))
 assert.deepEqual(a.describe(small.id,false).inputs,[detail.inputs[1]])
 assert.equal(preview(small,'sample.md',sha(data)).text,data.toString())
})
