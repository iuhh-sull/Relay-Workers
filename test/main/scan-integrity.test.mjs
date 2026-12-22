import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {randomUUID} from 'node:crypto'
import path from 'node:path'
import {setImmediate as tick} from 'node:timers/promises'
import {fixture} from '../qa/fixture.mjs'

async function setup(t){
 const f=await fixture([
  "export {readProjectSource,readChunks,ordinary} from './src/permissions/project-source.ts'",
  "export {submitDesk} from './src/application/submissions.ts'",
  "export {localWorkspace} from './src/application/workspaces.ts'",
 ].join('\n'))
 t.after(()=>f.close())
 const folder=fs.mkdtempSync(path.join(path.dirname(f.tmp),'rw-cache-'))
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
 const put=(name,value)=>fs.writeFileSync(path.join(folder,name),value)
 const load=opts=>f.api.readProjectSource(folder,{workspace_cli:true,preview:true,...opts})
 f.api.store()
 return {a:f.api,folder,load,put}
}

test('import checks descriptor changes, hard links and current ignore rules',async t=>{
 const {a,folder,load,put}=await setup(t)
 put('one.py','print(1)')
 const file=path.join(folder,'one.py')
 const before=a.ordinary(file)
 const cold=load()
 await tick()
 fs.utimesSync(file,new Date(),new Date(Date.now()-60000))
 assert.throws(()=>[...a.readChunks(file,before)],/文件已变化/)
 fs.linkSync(file,path.join(folder,'other.py'))
 assert.equal(load().files.size,0)
 assert.throws(()=>load({selected:[{file:'one.py'}]}),/链接/)
 fs.unlinkSync(path.join(folder,'other.py'))
 fs.mkdirSync(path.join(folder,'sub'))
 put('sub/sample.py','print(2)')
 put('sub/.relayprivacy','sample.py\n')
 assert.throws(()=>load({rules_sha256:cold.rules_sha256}),/规则/)
 assert.throws(()=>load({selected:[{file:'sub/sample.py'}]}),/忽略/)
 assert.throws(()=>load({selected:[{file:'one.py'},{file:'ONE.py'}]}),/重复/)
})

test('interrupted asset verification cannot arm a reusable Windows watch',async t=>{
 const {a,folder,load,put}=await setup(t)
 const name='background.png',size=8*1024*1024
 const data=Buffer.alloc(size,0)
 data.set([137,80,78,71,13,10,26,10])
 put(name,data)
 const cold=load(),asset=cold.files.get(name)
 assert.equal(asset?.length,size)
 assert.equal(cold.stats.read_bytes,size)
 await tick()
 const db=a.store(),row=db.db.prepare("SELECT key,value FROM meta WHERE key LIKE 'asset:scan:%'").get()
 assert.ok(row)
 // Simulate an invalidated/corrupt entry and a failed attempt to rebuild,
 // followed by database recovery. A new read is required before reuse.
 db.db.prepare('UPDATE meta SET value=? WHERE key=?').run('broken',row.key)
 const read=fs.readSync
 let interrupted=false
 try{
  fs.readSync=(...args)=>{interrupted=true;throw Error('interrupted')}
  assert.equal(load().files.size,0)
 }finally{fs.readSync=read}
 assert.ok(interrupted)
 db.db.prepare('UPDATE meta SET value=? WHERE key=?').run(row.value,row.key)
 await tick()
 const checked=load()
 assert.equal(checked.files.get(name)?.sha256,asset.sha256)
 if(process.platform==='win32')assert.equal(checked.stats.read_bytes,size)
 await tick()
 const hot=load()
 assert.equal(hot.files.get(name)?.sha256,asset.sha256)
 assert.equal(hot.stats.read_bytes+hot.stats.reused_bytes,size)
 const file=path.join(folder,name)
 const fd=fs.openSync(file,'r+')
 try{fs.writeSync(fd,Buffer.from([42]),0,1,size-1)}finally{fs.closeSync(fd)}
 await tick()
 assert.notEqual(load().files.get(name)?.sha256,asset.sha256)
})

test('legacy upload review is idempotent and explicit selections cannot shrink',async t=>{
 const {a,folder,put}=await setup(t)
 put('plain.py','print(1)')
 put('hit.py','password="sample"')
 const destination=a.localWorkspace({op:'list'}).sites[0].destination
 for(const scope of [{file_scope:['plain.py','hit.py']},{lock_manifest:true}]){
  const q={op:'save',expected_version:0,provider:'demo',destination,...scope,operation_id:randomUUID(),
   folder,assistant_id:'default',access:'read',mode:'auto'}
  const {copy_review:{proof,expires}}=a.localWorkspace(q)
  assert.throws(()=>a.localWorkspace({...q,copy_choice:{proof,expires,include:[]}}),/不能部分导入/)
 }
 const q={task:'Check',provider:'demo',access:'read',files:[{file:'hit.py',data:''}]}
 const rows=[Buffer.from('password="sample"')]
 const {copy_review:{proof,expires}}=a.submitDesk(q,rows)
 const reviewed={...q,copy_choice:{proof,expires,include:[0]}}
 const receipt=a.submitDesk(reviewed,rows)
 assert.deepEqual(a.submitDesk(reviewed,rows),receipt)
 assert.equal(a.store().db.prepare('SELECT count(*) AS n FROM tasks').get().n,1)
})

test('a corrupt index bucket is rebuilt after restart; no bucket can grant a private file',async t=>{
 const {a,put,load}=await setup(t)
 for(let i=0;i<300;i++)put('f'+i+'.py','print(0)')
 put('private.py','password="fixture"')
 const scan=()=>load({excludePrivate:true})
 const cold=scan()
 assert.equal(cold.stats.checked,301)
 assert.equal(cold.files.size,300)
 assert.equal(cold.files.has('private.py'),false)
 a.closeStorage()
 a.store()
 assert.equal(scan().stats.reused,301)
 const db=a.store().db
 const rows=db.prepare("SELECT key FROM meta WHERE key GLOB 'copy-index:*'").all()
 assert.ok(rows.length>1&&rows.length<=256)
 db.prepare('UPDATE meta SET value=? WHERE key=?').run('corrupt',rows[0].key)
 a.closeStorage()
 a.store()
 const recovered=scan()
 assert.ok(recovered.stats.checked>0&&recovered.stats.checked<301)
 assert.deepEqual([...recovered.files.keys()],[...cold.files.keys()])
 assert.deepEqual(recovered.restricted,cold.restricted)
 put('f101.py','password="changed"')
 await tick()
 const changed=scan()
 assert.equal(changed.files.has('f101.py'),false)
 assert.equal(changed.stats.checked,1)
})
