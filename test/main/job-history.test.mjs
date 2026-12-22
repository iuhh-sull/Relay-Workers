import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import path from 'node:path'
import fs from 'node:fs'
import {sandbox,desk} from '../demo/helpers.mjs'

async function setup(t){
 const host=sandbox(t)
 const service=await desk(t,host,false)
 const {post,state}=service
 const sites=await post('action',{action:'local_sites',op:'list'})
 const provider='records-site'
 await post('action',{action:'local_sites',op:'register',provider,model:'tiny',baseURL:'http://127.0.0.1:11992/v1',
   endpoint_scope:'loopback',auth_mode:'none',confirmed_local:true,operation_id:randomUUID(),expected_hash:sites.registry_hash})
 const db=new DatabaseSync(path.join(state,'relay.sqlite'))
 db.exec('PRAGMA busy_timeout=5000')
 t.after(()=>db.close())
 const detail=id=>post('detail',{id})
 async function make(task,fields={},stop=true){
  const {id}=await post('new',{provider,task,...fields})
  if(stop)await post('cancel',{id})
  return detail(id)
 }
 const request=(d,op,overrides={},code=200)=>post('action',{action:'local_history',op,job_id:d.job_id,record_version:d.record_version,
   ...(['delete','purge'].includes(op)?{expected_version:d.event,confirmed:true}:{}),...overrides},code)
 return {...service,host,db,make,detail,request,dir:id=>path.join(state,'jobs',id)}
}

test('已结束和手动归档分开，移动不更改任务事件，跨重启、跨页可恢复，旧版本不能删除',async t=>{
 const {db,host,make,post,request,detail,stop}=await setup(t)
 const a=await make('测试历史甲')
 const b=await make('测试历史乙')
 const wait=await make('测试待确认',{schedule:{}},false)
 assert.equal(a.bucket,'main')
 assert.equal((await post('list',{bucket:'archive'})).jobs.length,0)
 await post('list',{bucket:'all'},400)
 await request(a,'delete',{confirmed:false},400)
 await request(a,'purge',{},400)
 await request(a,'delete',{job_id:'../other'},400)
 await request(a,'delete',{expected_version:a.event+1},400)
 assert.match((await request(wait,'delete',{},400)).error,/尚未结束/)
 await request(wait,'archive')
 assert.equal((await detail(wait.job_id)).status,wait.status)
 await request(a,'archive')
 await request(a,'delete',{},400)
 const page=await post('list',{bucket:'archive',limit:1,history_after:0})
 assert.equal(page.jobs[0].id,a.job_id)
 assert.equal(page.hasMore,true)
 assert.equal(page.moves.length,2)
 assert.equal((await post('list',{bucket:'archive',offset:1})).jobs[0].id,wait.job_id)
 assert.deepEqual((await post('list')).jobs.map(r=>r.id),[b.job_id])
 const archived=await detail(a.job_id)
 assert.equal(archived.event,a.event)
 assert.equal(archived.updated,a.updated)
 await request(archived,'unarchive')
 const main=await detail(a.job_id)
 await request(a,'delete',{},400)
 await request(main,'delete')
 const trashed=await detail(a.job_id)
 assert.equal(trashed.bucket,'trash')
 await request(trashed,'restore')
 await request(trashed,'purge',{},400)
 assert.equal((await detail(a.job_id)).event,a.event)
 assert.deepEqual(db.prepare('pragma foreign_key_check').all(),[])
 await stop()
 const other=await desk(t,host,false)
 assert.equal((await other.post('list',{bucket:'archive'})).jobs[0].id,wait.job_id)
 assert.equal((await other.post('detail',{id:a.job_id})).bucket,'main')
})

test('永久删除只影响这条记录及副本，事务回滚可恢复，事件游标不倒退',async t=>{
 const {db,make,post,request,detail,dir}=await setup(t)
 const b=await make('保留此记录')
 const op=randomUUID()
 const a=await make('测试副本',{access:'read',operation_id:op,files:[{file:'sample.txt',data:Buffer.from('data').toString('base64')}]})
 const id=a.job_id
 const memory=async fields=>post('action',{action:'worker_memory',op:'add',text:'回收测试',operation_id:randomUUID(),expected_version:0,...fields})
 await memory({job_id:id})
 await memory({project_id:'example',assistant_id:'default',job_id:id})
 await memory({project_id:'example'})
 const floor=Number(db.prepare('SELECT max(rowid) AS n FROM events').get().n)
 const backup=job=>'merge-undo:'+job+':'+op+':0'
 for(const job of [id,b.job_id])db.prepare('INSERT INTO meta VALUES(?,?)').run(backup(job),'test-only')
 const retained=job=>!!db.prepare('SELECT 1 FROM meta WHERE key=?').get(backup(job))
 await request(a,'delete')
 const trashed=await detail(id)
 db.exec("CREATE TRIGGER history_failure BEFORE DELETE ON tasks BEGIN SELECT RAISE(ABORT,'rollback'); END;")
 await request(trashed,'purge',{},400)
 assert.equal((await detail(id)).bucket,'trash')
 assert.ok(fs.existsSync(path.join(dir(id),'snapshot.json')))
 assert.equal(db.prepare('SELECT count(*) AS n FROM memories').get().n,3)
 assert.equal(retained(id),true)
 db.exec('DROP TRIGGER history_failure')
 assert.equal((await request(trashed,'purge')).cleanup,false)
 assert.equal(retained(id),false)
 assert.equal(retained(b.job_id),true)
 assert.equal(fs.existsSync(dir(id)),false)
 assert.ok(fs.existsSync(path.join(dir(b.job_id),'snapshot.json')))
 assert.equal((await detail(b.job_id)).task,b.task)
 assert.match((await post('detail',{id},400)).error,/永久删除/)
 for(const table of ['events','messages','facts','checkpoints','outbox','screens','deliveries','leases'])
  assert.equal(db.prepare('SELECT count(*) AS n FROM '+table+' WHERE job=?').get(id).n,0)
 assert.equal(db.prepare('SELECT count(*) AS n FROM memories').get().n,1)
 assert.equal(db.prepare('SELECT count(*) AS n FROM tasks WHERE id=?').get(id).n,0)
 assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
 const next=await make('下一条任务')
 assert.ok(db.prepare('SELECT min(rowid) AS n FROM events WHERE job=?').get(next.job_id).n>floor)
 assert.equal((await post('action',{action:'local_submission_receipt',operation_id:op})).id,id)
})

test('投递、运行席位、活动前置任务及链接目录阻止误删，结束后的依赖仍可查看',async t=>{
 const {post,db,make,request,detail,dir}=await setup(t)
 const a=await make('前置记录')
 const id=a.job_id
 db.prepare('INSERT INTO leases VALUES(?,?,?,?)').run(id,'test',process.pid,randomUUID())
 await request(a,'delete',{},400)
 db.prepare('DELETE FROM leases WHERE job=?').run(id)
 db.prepare('INSERT INTO deliveries VALUES(?,?,?,?,?,?,?)').run(randomUUID(),id,randomUUID(),0,process.pid,a.event,'uncertain')
 await request(a,'delete',{},400)
 db.prepare('DELETE FROM deliveries WHERE job=?').run(id)
 const b=await make('依赖记录',{schedule:{depends_on:[id]}},false)
 await request(a,'delete')
 const trashed=await detail(id)
 assert.match((await request(trashed,'purge',{},400)).error,/依赖/)
 await post('cancel',{id:b.job_id})
 if(process.platform!=='win32'){
  fs.renameSync(dir(id),dir(id)+'-orig')
  fs.symlinkSync(dir(b.job_id),dir(id),'dir')
  await request(trashed,'purge',{},400)
  assert.ok(fs.existsSync(path.join(dir(b.job_id),'snapshot.json')))
  fs.unlinkSync(dir(id))
  fs.renameSync(dir(id)+'-orig',dir(id))
 }
 await request(trashed,'purge')
 assert.equal((await detail(b.job_id)).dependencies.items[0].status,'deleted')
})
