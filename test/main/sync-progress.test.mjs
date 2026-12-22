import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {fixture} from '../qa/fixture.mjs'

for(const local of [false,true])test('已确认刷新优先于旧差异，冲突项仍从'+(local?'前次副本':'检查点')+'恢复',async t=>{
 const f=await fixture(`
  export {prepareRun} from './src/application/run.ts'
  export {recoveryFiles} from './src/application/recovery-files.ts'
  export {syncWorkspace,applyWorkspaceSync} from './src/runtime/workspace-sync.ts'
  export {freezeWork,savedFiles,thawWork,retireWork} from './src/runtime/progress.ts'
 `)
 t.after(f.close)
 const a=f.api,folder=fs.mkdtempSync(path.join(import.meta.dirname,'sync-progress-'))
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
 const put=(name,value)=>fs.writeFileSync(path.join(folder,name),value)
 put('a.py','r1')
 put('b.py','r1')
 const {job_id:id}=a.prepareRun({folder,task:'sync checkpoint'})
 const job=a.read(id),base=a.snapshot(job)
 job.status='answered'
 job.pid=process.pid
 job.context.toolRuntime={terminal:'desk',workspaceSync:2}
 const copy=new Map([['a.py',Buffer.from('r2')],['b.py',Buffer.from('work')]])
 await a.freezeWork(job,base,async()=>copy,[])
 if(local)a.retireWork(job)
 a.persist(job)
 for(const value of ['r2','r3']){
  put('a.py',value)
  put('b.py','host')
  a.syncWorkspace({job_id:id,revision:job.revision,operation_id:randomUUID()})
  await a.applyWorkspaceSync(a.read(id),base,{syncCheckpoint:'offline',addInputs(){},ask:async q=>{
   if(q.name==='b.py')return {conflict:true,next:4}
   return {ok:true,identical:value==='r2',refreshed:value==='r3',next:2}
  }})
 }
 const after=a.read(id),now=a.snapshot(after)
 assert.equal(now.get('a.py').toString(),'r3')
 assert.equal(now.get('b.py').toString(),'r1')
 const resumed=local?a.savedFiles(after,now):a.thawWork(after,now).files
 assert.equal(resumed.get('b.py').toString(),'work')
 assert.equal(resumed.get('a.py').toString(),'r3')
 after.pid=undefined
 after.status='interrupted'
 a.persist(after)
 const record=a.read(id)
 const point=record.context.workPoint??record.context.localPoint
 const recovery=a.recoveryFiles({id,revision:record.revision,expected_version:record.event,point:point.sha256})
 assert.deepEqual(recovery.changes.map(c=>c.file),['b.py'])
})
