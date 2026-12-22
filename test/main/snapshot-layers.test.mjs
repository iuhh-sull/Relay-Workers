import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {collectionScenario} from '../qa/collection-scenario.mjs'

test('ordinary reads open the full input chain but load only live bodies',async t=>{
 const {a,id,read,put,sync}=await collectionScenario(t)
 const text=n=>String(n)+'x'.repeat(96*1024)
 put('retained.py','also current')
 for(let n=1;n<=4;n++){
  put('source.py',text(n))
  assert.equal((await sync()).refreshed,1)
 }
 const r=read(),layers=r.context.workspaceLayers
 assert.equal(layers.length,4)
 const file=layer=>path.join(a.dir(id),'sync-'+layer.hash+'.json')
 const input=fs.readSync
 let bytes=0
 const counter=t.mock.method(fs,'readSync',(...args)=>{
  const n=input(...args)
  bytes+=n
  return n
 })
 const files=a.snapshot(r)
 counter.mock.restore()
 assert.equal(files.get('source.py').toString(),text(4))
 assert.equal(files.get('retained.py').toString(),'also current')
 assert.ok(bytes<2*text(4).length,'expected a single active body, read '+bytes+' bytes')

 const earlier={...r,context:{...r.context,workspaceLayers:layers.slice(0,1)}}
 assert.equal(a.snapshot(earlier).get('source.py').toString(),text(1))
 const wrong=structuredClone(r)
 wrong.context.workspaceLayers[1].refresh[0][1]='0'.repeat(64)
 assert.throws(()=>a.snapshot(wrong))
 const missing=structuredClone(r)
 missing.context.workspaceLayers.at(-1).refresh.push(['retained.py','0'.repeat(64)])
 assert.throws(()=>a.snapshot(missing))
 const rejected=structuredClone(r)
 rejected.context.workspaceLayers.at(-1).omit=['source.py']
 const retained=a.snapshot(rejected).get('source.py')
 assert.equal(retained.toString(),text(3))
 assert.ok(Buffer.isBuffer(retained))
 for(const [layer,pos] of [[layers[0],12],[layers.at(-1),-1]]){
  const name=file(layer),data=fs.readFileSync(name),damaged=Buffer.from(data)
  damaged[pos<0?data.length+pos:pos]^=1
  fs.writeFileSync(name,damaged)
  try{assert.throws(()=>a.snapshot(r))}finally{fs.writeFileSync(name,data)}
 }
 assert.equal(a.snapshot(r).get('source.py').toString(),text(4))
})
