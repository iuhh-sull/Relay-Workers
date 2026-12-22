import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import {build} from 'esbuild'
import fs from 'node:fs'
import path from 'node:path'
import {pathToFileURL} from 'node:url'
import {testTemp} from '../temp.mjs'
const MiB=1024**2

test('大素材跨任务复用、完整性核对、内容变化和独立清理',async t=>{
 const base=testTemp('asset-'),outfile=path.join(base,'server','test.mjs')
 t.after(()=>{close?.();fs.rmSync(base,{recursive:true,force:true})})
 let close
 const folder=path.join(base,'project')
 fs.mkdirSync(folder)
 const file=path.join(folder,'scene.blend')
 fs.writeFileSync(file,Buffer.from('BLENDER\0asset demo'))
 fs.truncateSync(file,9*MiB)
 await build({platform:'node',format:'esm',bundle:true,outfile,packages:'external',
  define:{'process.env.LOCALAPPDATA':JSON.stringify(path.join(base,'local'))},
  stdin:{resolveDir:process.cwd(),contents:[
   "export {localWorkspace} from './src/application/workspaces.ts'",
   "export {prepareRun} from './src/application/run.ts'",
   "export {trackCopy} from './src/permissions/copy-progress.ts'",
   "export {dataRoot} from './src/config/paths.ts'",
   "export {snapshot,read,closeStorage} from './src/state.ts'",
   "export {requestStop} from './src/orchestration/control.ts'",
   "export {localHistory} from './src/application/history.ts'"
  ].join('\n')}})
 fs.writeFileSync(path.join(base,'server','profiles.json'),JSON.stringify({providers:{
  fixture:{backend:'codex',model:'model',secret:'FIXTURE_KEY',baseURL:'https://test.example.org/v1'}
 },roles:{general:'Review'}}))
 const api=await import(pathToFileURL(outfile))
 close=()=>api.closeStorage()
 const {destination}=api.localWorkspace({op:'list'}).sites[0]
 const bundle='test',task='Validate asset'
 api.localWorkspace({op:'save',provider:'fixture',mode:'confirm',access:'read',destination,folder,bundle,
  expected_version:0,operation_id:randomUUID()})
 const start=()=>{
  const progress=[]
  const {job_id}=api.trackCopy(p=>progress.push(p),()=>api.prepareRun({task,bundle}))
  const last=progress.filter(p=>p.phase==='snapshot').at(-1)
  assert.ok(last&&last.bytes===9*MiB)
  return {id:job_id,reused:last.reused_bytes,elapsed:last.elapsed_ms}
 }
 const digest=id=>{
  const data=api.snapshot(api.read(id)).get('scene.blend')
  return createHash('sha256').update(Buffer.concat([...data.chunks()])).digest('hex')
 }
 const purge=id=>{
  const {event}=api.requestStop(id,'cancel')
  const info=api.localHistory({op:'delete',job_id:id,record_version:0,expected_version:event,confirmed:true})
  const receipt=api.localHistory({op:'purge',job_id:id,record_version:info.record_version,expected_version:event,confirmed:true})
  assert.equal(receipt.cleanup,false)
 }
 const assets=path.join(api.dataRoot,'assets-v1')
 const first=start(),second=start()
 t.diagnostic(JSON.stringify({first_ms:first.elapsed,repeat_ms:second.elapsed,reused:second.reused}))
 assert.equal(first.reused,0)
 assert.equal(second.reused,9*MiB)
 assert.equal(fs.readdirSync(assets).length,1)
 assert.equal(digest(first.id),digest(second.id))
 const before=digest(first.id)
 purge(first.id)
 assert.equal(digest(second.id),before)
 const fd=fs.openSync(file,'r+')
 fs.writeSync(fd,Buffer.from('updated'),0,7,30);fs.closeSync(fd)
 const third=start()
 assert.notEqual(digest(third.id),before)
 assert.equal(third.reused,0)
 assert.equal(digest(second.id),before)
 assert.equal(fs.readdirSync(assets).length,2)
 purge(second.id)
 const asset=path.join(assets,fs.readdirSync(assets)[0])
 const st=fs.statSync(asset)
 assert.equal(st.nlink,1)
 const tamper=fs.openSync(asset,'r+')
 fs.writeSync(tamper,Buffer.alloc(32),0,32,100);fs.closeSync(tamper)
 assert.throws(()=>digest(third.id),/认证/)
 purge(third.id)
 assert.equal(fs.readdirSync(assets).length,0)
})
