import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {fixture} from '../qa/fixture.mjs'

async function setup(t){
 const f=await fixture(`
  export {freezeWork,retireWork,thawWork} from './src/runtime/progress.ts';
  export {currentChanges,changePreview} from './src/runtime/change-preview.ts';
  export {describe} from './src/application/workbench.ts';
  export {liveDetail} from './src/application/live-detail.ts';
  export {pane} from './frontend/components/view.ts';
  export {setLocale} from './frontend/components/i18n.ts';
 `)
 t.after(f.close)
 const api=f.api
 const base=new Map([['demo.ts',Buffer.from('before\n')],['removed.md',Buffer.from('old\n')]])
 const r=api.create(randomUUID(),api.jobInput.parse({task:'edit project',classification:'public',
  approved_providers:['demo'],provider:'demo',workspace:'isolated-copy',tools:['filesystem']}),'demo',base)
 r.pid=process.pid
 r.status='running'
 return {api,r,base}
}

test('checkpoint preview is local, redacted, bilingual and cleared on the next turn or a clean copy',async t=>{
 const {api,r,base}=await setup(t)
 const secret='test-fixture-value'
 const after=new Map([['demo.ts',Buffer.from('after\npassword='+secret+'\n')],['new & test.md',Buffer.from('<script>test()</script>\n')]])
 let reads=0
 await api.freezeWork(r,base,async()=>{reads++;return after},[])
 api.persist(r)
 const stored=api.read(r.id)
 const full=api.describe(r.id,true,stored)
 const delta=api.liveDetail(stored,true,full.live_key,full.event)
 assert.equal(reads,1)
 assert.deepEqual(delta.fields.changes,full.changes)
 assert.equal(full.changes.count,3)
 assert.deepEqual(full.changes.files.map(row=>row.status),['modified','added','deleted'])
 assert.match(full.changes.patch,/\+after/)
 assert.doesNotMatch(JSON.stringify(full.changes),new RegExp(secret))
 assert.equal(api.status(stored).changes,undefined)
 assert.deepEqual(api.thawWork(stored,base).files,after)
 globalThis.document={documentElement:{}}
 t.after(()=>{delete globalThis.document})
 for(const lang of ['zh','en']){
  api.setLocale(lang)
  const html=api.pane(full,'changes')
  assert.match(html,lang==='zh'?/运行中变更/:/Live changes/)
  assert.match(html,/new &amp; test.md/)
  assert.doesNotMatch(html,/downloadPatch|downloadZip|copyApply|<script>|test-fixture-value/)
  const formal=api.pane({...full,status:'answered',manifest:'proof',reply:1,artifacts_enabled:true,
   files:[{file:'ready.txt',status:'added',bytes:8,sha256:'hash'}]},'changes')
  assert.match(formal,/downloadZip/)
  assert.doesNotMatch(formal,/运行中变更|Live changes|demo.ts/)
 }
 api.retireWork(r)
 assert.equal(api.currentChanges(r).count,3)
 for(const changed of [{reply:1},{status:'answered'},{revision:2},{generation:2},{pid:98765}])
  assert.equal(api.currentChanges({...r,...changed}),undefined)
 await api.freezeWork(r,base,async()=>base,[])
 api.persist(r)
 assert.equal(api.liveDetail(r,true,full.live_key,full.event).fields.changes,null)
 assert.equal(api.describe(r.id,true,r).changes,undefined)
})
test('large, binary and partial deltas are bounded, never reread assets and respect patch output',async t=>{
 const {api,r,base}=await setup(t)
 let reads=0
 base.set('asset.bin',{length:2**31,*chunks(){reads++;throw Error('unexpected read')}})
 const items=[['asset.bin',null],['bytes.dat',Buffer.of(0,3)],['password.txt',Buffer.from('hidden')],
  ...Array.from({length:300},(_,i)=>['long-file-name-'+i+'.md',Buffer.from('example '.repeat(200))])]
 const delta={items,excluded:{limits:1,restricted:0,unreadable:0}}
 const point={at:Date.now(),sha256:'checkpoint',changed:items.length}
 const result=api.changePreview(r,base,delta,point).preview
 assert.equal(reads,0)
 assert.equal(result.incomplete,true)
 assert.equal(result.count,items.length)
 assert.ok(result.files.length<=24)
 assert.equal(result.files[0].skipped,'large')
 assert.equal(result.files[1].skipped,'binary')
 assert.doesNotMatch(JSON.stringify(result),/password.txt|hidden/)
 assert.ok(Buffer.byteLength(JSON.stringify(result))<=12500)
 r.job.output=['artifacts']
 assert.equal(api.changePreview(r,base,delta,point).preview.patch,undefined)
 r.job.output=['test_report']
 assert.equal(api.changePreview(r,base,delta,point),undefined)
})
