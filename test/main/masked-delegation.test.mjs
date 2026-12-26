import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {fixture,sha} from '../qa/fixture.mjs'

async function scenario(t){
 const f=await fixture(`
  export {localWorkspace} from './src/application/workspaces.ts'
  export {prepareRun} from './src/application/run.ts'
  export {workspace,projectFiles} from './src/permissions/workspaces.ts'
  export {config} from './src/task-policy.ts'
  export {reviewCopy,protectedDigest,maskedCandidates} from './src/application/copy-review.ts'
  export {maskProtected} from './src/permissions/protected-copy.ts'
  export {reviewItems} from './src/permissions/copy-report.ts'
  export {applyRemembered,rememberMasked} from './src/application/review-delegation.ts'
 `)
 t.after(f.close)
 const folder=fs.mkdtempSync(path.join(path.dirname(f.tmp),'masked-'))
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true,maxRetries:5}))
 const a=f.api,task='offline development',put=(file,text)=>fs.writeFileSync(path.join(folder,file),text)
 put('main.py','print(1)')
 const r=a.read(a.prepareRun({folder,task}).job_id)
 const w=a.workspace(r.job.bundle),run=(extra={})=>a.prepareRun({bundle:w.bundle,task,...extra})
 const scan=()=>a.projectFiles(w,r.job,a.config.providers[w.provider],true)
 const file='sample.ts',value='demo-'+randomUUID(),raw='const api_key = "'+value+'";\nconst retries = 2;\n'
 put(file,raw)
 function approve(names){
  const files=scan()
  const {copy_review:review}=a.reviewCopy(files,[],undefined,false,false,w)
  const protect=[],include=[]
  for(const [index,item] of review.items.entries())(names.includes(item.file)?protect:include).push(index)
  a.reviewCopy(files,[],{proof:review.proof,expires:review.expires,unavailable:[],protect,include},false,false,w)
  a.transaction(s=>a.rememberMasked(s,w,files,names))
  return files
 }
 return {a,w,run,scan,approve,put,file,value,raw}
}

test('已授权动态目录只有本机明确记住的脱敏版本能直接用于新任务',async t=>{
 const {a,w,run,scan,approve,file,value,raw}=await scenario(t)
 assert.equal(run().review_required,1)
 const original=scan()
 assert.throws(()=>a.transaction(s=>a.rememberMasked(s,w,original,[file])),/脱敏副本/)
 approve([])
 assert.equal(run().review_required,1)
 const expected=approve([file]).get(file)
 assert.ok(!expected.includes(value))
 const operation_id=randomUUID(),receipt=run({operation_id})
 assert.equal(receipt.review_required,undefined)
 const job=a.read(receipt.job_id)
 assert.equal(job.job.bundle,w.bundle)
 assert.deepEqual(a.snapshot(job).get(file),expected)
 assert.ok(!JSON.stringify(receipt).includes(value))
 assert.equal(run({operation_id}).duplicate,true)
 const record=a.store().db.prepare("SELECT key,value FROM meta WHERE key GLOB 'workspace:masked:*'").all()
 assert.equal(record.length,1)
 for(const needle of [value,file,expected.toString()])assert.ok(!JSON.stringify(record).includes(needle))
 assert.equal(run({selected_files:[file]}).review_required,1)
 assert.equal(run({selected_files:[{file,sha256:sha(Buffer.from(raw))}]}).review_required,1)
 const readOnly=a.read(run({access:'read'}).job_id)
 assert.equal(readOnly.job.file_access,'read')
 assert.deepEqual(a.snapshot(readOnly).get(file),expected)
})

test('未确认的同批文件仍须人工核对，混合批次不会向草稿发布任何原件',async t=>{
 const {a,w,run,scan,approve,put,file,value,raw}=await scenario(t)
 put('other.ts',raw)
 const expected=approve([file]).get(file)
 const files=scan()
 assert.deepEqual([...a.applyRemembered(w,files)],[file])
 assert.deepEqual(a.reviewItems(files).map(hit=>hit.file),['other.ts'])
 assert.deepEqual(files.get(file),expected)
 const mixed=run()
 assert.equal(mixed.review_required,1)
 assert.equal(a.snapshot(a.read(mixed.job_id)).size,0)
 assert.ok(!JSON.stringify(mixed).includes(value))
 approve(['other.ts'])
 const ready=run()
 assert.equal(ready.review_required,undefined)
 for(const data of a.snapshot(a.read(ready.job_id)).values())assert.ok(!data.includes(value))
})

test('换值、普通行变化、改名、授权版本、来源身份、规则和站点变化都不能复用',async t=>{
 const {a,w,run,scan,approve,put,file,value,raw}=await scenario(t)
 approve([file])
 for(const patch of [
  {version:w.version+1},{identity:'0'.repeat(64)},{provider:'other'},{destination:'0'.repeat(64)},
  {folder:w.folder+'-other'},{bundle:w.bundle+'-other'},{assistant_id:'other'},{ignore:'private/'},
  {rules_sha256:undefined},{rules_sha256:'0'.repeat(64)},{file_scope:[file]},{lock_manifest:true},{pins:[]}
 ]){
  const files=scan()
  assert.equal(a.applyRemembered({...w,...patch},files).size,0)
  assert.equal(a.reviewItems(files).length,1)
 }
 for(const changed of [raw.replace(value,'demo-'+randomUUID()),raw.replace('retries = 2','retries = 3')]){
  put(file,changed)
  const receipt=run()
  assert.equal(receipt.review_required,1)
  assert.equal(a.snapshot(a.read(receipt.job_id)).size,0)
 }
 fs.renameSync(path.join(w.folder,file),path.join(w.folder,'renamed.ts'))
 put('renamed.ts',raw)
 assert.equal(run().review_required,1)
 put('.gitignore','dist/\n')
 assert.throws(()=>run(),/忽略规则/)
})

test('仅本机授权和主端明确请求同时存在时，可为新文件代脱敏；无法安全处理时仍扣留',async t=>{
 const {a,w,file,raw,value,run,put}=await scenario(t)
 assert.equal(run({mask_sensitive:true}).review_required,1)
 assert.throws(()=>run({delegate_mask:true}))
 assert.throws(()=>run({mask_sensitive:true,selected_files:[file]}))
 fs.unlinkSync(path.join(w.folder,file))
 const save=(expected_version,delegate_mask)=>a.localWorkspace({
  op:'save',folder:w.folder,bundle:w.bundle,assistant_id:w.assistant_id,provider:w.provider,destination:w.destination,
  mode:w.mode,access:w.access,delegate_mask,expected_version,operation_id:randomUUID()
 })
 const approved=save(w.version,true)
 assert.equal(a.localWorkspace({op:'list'}).items.find(x=>x.bundle===w.bundle).delegate_mask,true)
 put(file,raw)
 assert.equal(run().review_required,1)
 const approvedCopy=run({mask_sensitive:true})
 assert.equal(approvedCopy.review_required,undefined)
 const projected=a.snapshot(a.read(approvedCopy.job_id)).get(file)
 assert.ok(projected.includes('[relay-protected-')&&!projected.includes(value))
 put('unknown.txt','password="'+value+'"')
 const pending=run({mask_sensitive:true})
 assert.equal(pending.review_required,1)
 assert.equal(a.snapshot(a.read(pending.job_id)).size,0)
 fs.unlinkSync(path.join(w.folder,file))
 fs.unlinkSync(path.join(w.folder,'unknown.txt'))
 save(approved.version,false)
 put(file,raw)
 assert.equal(run({mask_sensitive:true}).review_required,1)
})

test('同内容和相对路径的标记只在同一工作区、站点和助手内稳定',async t=>{
 const {a,w,file,raw}=await scenario(t)
 const view=scope=>a.maskProtected(file,Buffer.from(raw),a.protectedDigest(scope))
 const original=view(w)
 assert.ok(original)
 assert.deepEqual(view({...w}),original)
 for(const change of [{bundle:'second'},{identity:'0'.repeat(64)},{destination:'1'.repeat(64)},{provider:'new'},{assistant_id:'new'}])
  assert.notDeepEqual(view({...w,...change}),original)
})

test('记住脱敏后，其他文件未命中规则的重复原值仍被扣留',async t=>{
 const {a,run,approve,put,file,value}=await scenario(t)
 approve([file])
 put('notes.txt','// plain copy: '+value+'\n')
 const receipt=run()
 assert.equal(receipt.review_required,1)
 assert.equal(a.snapshot(a.read(receipt.job_id)).size,0)
 assert.ok(!JSON.stringify(receipt).includes(value))
})

test('跨块字节串也能扣留，未变化的普通大文件无需重读',async t=>{
 const {a,w,scan,value}=await scenario(t)
 const files=scan(),base=new Map()
 const data=Buffer.from('prefix '+value+' suffix')
 const unchanged={length:12,sha256:'0'.repeat(64),text:true,*chunks(){throw Error('unnecessary read')}}
 base.set('unchanged.txt',unchanged)
 files.set('unchanged.txt',unchanged)
 files.set('alias.txt',{length:data.length,sha256:sha(data),text:true,*chunks(){
  yield data.subarray(0,10);yield data.subarray(10,16);yield data.subarray(16)
 }})
 a.maskedCandidates(w,files,base)
 assert.deepEqual(a.reviewItems(files).map(x=>x.file),['sample.ts','alias.txt'])
})

test('首次本机导入和已记住的主端派单均拒绝未完成的跨文件核对',async t=>{
 const {a,w,run,approve,put,file,value}=await scenario(t)
 approve([file])
 const batch=Array.from({length:128},(_,i)=>'password = "demo-table-'+i+'"').join('\n')
 put('table.py',batch)
 put('notes.txt','// '+value+'\n')
 const start=()=>a.localWorkspace({op:'save',folder:w.folder,bundle:'other',provider:w.provider,
  assistant_id:w.assistant_id,destination:w.destination,mode:w.mode,access:w.access,
  task:'offline test',expected_version:0,operation_id:randomUUID()})
 assert.throws(start,/128/)
 assert.throws(()=>run(),/128/)
 put('table.py',batch+'\npassword = "'+value+'"\n')
 assert.throws(start,/128/)
 put('table.py',batch.split('\n').slice(1).join('\n'))
 const {copy_review}=start()
 assert.equal(copy_review.items.find(item=>item.file==='notes.txt')?.unavailable,true)
 assert.ok(copy_review.items.find(item=>item.file==='table.py')?.protectable)
 assert.equal(run().review_required,2)
})

test('原件自身含有重复原值时，当前批次的其他文件也须核对',async t=>{
 const {a,w,scan,put,file,raw,value}=await scenario(t)
 put(file,raw+'// '+value+'\n')
 put('notes.txt','// '+value+'\n')
 const files=scan()
 assert.equal(a.maskedCandidates(w,files).size,0)
 assert.deepEqual(a.reviewItems(files).map(hit=>hit.file).sort(),['notes.txt',file])
})
