import {test} from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import fs from 'node:fs'
import path from 'node:path'
import {tmpdir} from 'node:os'
import {randomUUID} from 'node:crypto'
import {fixture} from '../qa/fixture.mjs'

const compiled=await build({stdin:{resolveDir:process.cwd(),contents:[
 "export {treeSelection} from './frontend/components/tree-selection.ts'",
 "export {allowFiles} from './src/permissions/copy-filter.ts'",
 "export {CopyIgnore} from './shared/copy-ignore.ts'"
].join('\n')},bundle:true,platform:'node',format:'esm',write:false})
const api=await import('data:text/javascript;base64,'+Buffer.from(compiled.outputFiles[0].contents).toString('base64'))
const {treeSelection,CopyIgnore,allowFiles}=api
const files=['src/app.ts','src/logs/a.log','private/old','a[b]/data','other/me.md']
const choose=(...files)=>files.map(file=>({file}))

test('排除目录后新文件跟随范围，保留手写规则，路径只匹配根目录下的字面值',()=>{
 const state=treeSelection({include:'',ignore:'*.bak',fixed:false})
 state.toggle('private/',false)
 state.toggle('a[b]/',false)
 const result=state.scope(choose(files[0],files[1],files[4]))
 assert.equal(result.files,undefined)
 const filter=new CopyIgnore(result.ignore)
 for(const name of ['private/new.ts','a[b]/new.ts','src/data.bak','.env'])assert.ok(filter.excludes(name),name)
 for(const name of ['src/new.ts','src/private/new.ts','ab/new.ts'])assert.equal(filter.excludes(name),false,name)
 state.toggle('private/',true)
 assert.equal(new CopyIgnore(state.scope(choose(files[0],files[2])).ignore).excludes('private/new.ts'),false)
 state.reset(true)
 assert.deepEqual(state.scope(choose(...files)),{include:'',ignore:'*.bak'})
})
test('清空后明确选择目录，支持嵌套排除，单独勾选文件仍可固定',()=>{
 const state=treeSelection({include:'',ignore:'*.bak',fixed:false})
 state.reset(false)
 assert.deepEqual(state.scope([]).files,[])
 state.toggle('src/',true)
 state.toggle('src/logs/',false)
 const r=state.scope(choose('src/app.ts'))
 assert.equal(r.files,undefined)
 assert.ok(allowFiles(r.include)('src/new.ts'))
 assert.equal(allowFiles(r.include)('other/src/new.ts'),false)
 assert.ok(new CopyIgnore(r.ignore).excludes('src/logs/new.log'))
 state.reset(false)
 state.toggle('src/app.ts',true)
 assert.deepEqual(state.scope(choose('src/app.ts')).files,['src/app.ts'])
})
test('逐项清空排除整个目录，逐项恢复保持精确，点选目录才恢复动态范围',()=>{
 const state=treeSelection({include:'',ignore:'*.tmp',fixed:false})
 const keep=choose('other.txt'),one=choose('src/a.ts','other.txt'),both=choose('src/a.ts','src/sub/b.ts','other.txt')
 state.toggle('src/a.ts',false,choose('src/sub/b.ts','other.txt'))
 assert.equal(new CopyIgnore(state.scope(choose('src/sub/b.ts','other.txt')).ignore).excludes('src/new.ts'),false)
 state.toggle('src/sub/b.ts',false,keep)
 assert.ok(new CopyIgnore(state.scope(keep).ignore).excludes('src/new.ts'))
 state.toggle('src/a.ts',true,one)
 assert.deepEqual(state.scope(one).files,one.map(v=>v.file))
 state.toggle('src/sub/b.ts',true,both)
 assert.deepEqual(state.scope(both).files,both.map(v=>v.file))
 state.toggle('src/',true,both)
 assert.deepEqual(state.scope(both),{include:'',ignore:'*.tmp'})
 state.toggle('src/',false,keep)
 state.toggle('other.txt',false,[])
 state.toggle('other.txt',true,keep)
 assert.deepEqual(state.scope(keep).files,['other.txt'])
})
test('旧清单、受限包含模式以及局部重新选中均不会扩大文件授权',()=>{
 for(const base of [{include:'',fixed:true},{include:'*.ts',fixed:false}]){
  const state=treeSelection({...base,ignore:'old/'})
  state.reset(false)
  state.toggle('src/',true)
  assert.deepEqual(state.scope(choose('src/app.ts')),{include:base.include,ignore:'old/',files:['src/app.ts']})
 }
 const state=treeSelection({include:'',ignore:'',fixed:false})
 state.toggle('private/',false)
 state.toggle('private/only.ts',true)
 assert.deepEqual(state.scope(choose('private/only.ts','other/me.md')).files,['private/only.ts','other/me.md'])
})

test('保存后导入与写回遵守同一目录排除，单项取消再锁定固定剩余清单',async t=>{
 const temp=tmpdir()
 const f=await fixture(`
  export {localWorkspace} from './src/application/workspaces.ts'
  export {projectIntent} from './src/application/project-intent.ts'
  export {inputs} from './src/policy.ts'
  export {projectOutput} from './src/permissions/project-output.ts'
  export {previewHash} from './src/permissions/copy-filter.ts'
 `)
 t.after(f.close)
 const folder=fs.mkdtempSync(path.join(temp,'relay-scope-save-'))
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true,maxRetries:5}))
 const {localWorkspace,projectIntent,inputs,projectOutput,previewHash}=f.api
 const bundle='tree-test',provider='demo'
 const destination=localWorkspace({op:'list'}).sites.find(s=>s.provider===provider).destination
 const save=(scope,selected,expected_version,lock_manifest)=>localWorkspace({
  op:'save',provider,folder,bundle,mode:'auto',access:'exec',destination,notes:[],
  ignore:scope.ignore,include:scope.include,file_scope:scope.files,preview_sha256:previewHash(selected),
  lock_manifest,expected_version,operation_id:randomUUID()
 })
 const put=file=>fs.writeFileSync(path.join(folder,file),'synthetic')
 fs.mkdirSync(path.join(folder,'docs'))
 for(const file of ['main.ts','skip.txt','docs/AGENTS.md'])put(file)
 const preview=localWorkspace({op:'preview',folder,bundle,notes:['docs/AGENTS.md']})
 const state=treeSelection({include:'',ignore:'',fixed:false})
 const rows=preview.manifest.filter(row=>!row.file.startsWith('docs/'))
 assert.equal(rows.length,preview.manifest.length-1)
 state.toggle('docs/AGENTS.md',false,rows)
 save(state.scope(rows),rows,0,false)
 put('docs/new.ts');put('new.ts')
 const current=()=>localWorkspace({op:'list'}).items.find(w=>w.bundle===bundle)
 const launch=()=>projectIntent({bundle,task:'check project'}).job
 const job=launch()
 assert.deepEqual([...inputs(job).keys()].sort(),['main.ts','new.ts','skip.txt'])
 const output=projectOutput(current(),job)
 assert.throws(()=>output.inspect('docs/future.ts'),/忽略/)
 assert.equal(output.inspect('future.ts').hash,null)
 const next=localWorkspace({op:'preview',folder,bundle,ignore:current().ignore})
 const pinned=next.manifest.filter(row=>row.file!=='skip.txt')
 state.toggle('skip.txt',false,pinned)
 save(state.scope(pinned),pinned,1,true)
 const w=current()
 assert.deepEqual(w.file_scope.sort(),['main.ts','new.ts'])
 assert.deepEqual(w.pins.map(row=>row.file).sort(),w.file_scope)
 put('future.ts')
 const locked=launch()
 assert.deepEqual([...inputs(locked).keys()].sort(),w.file_scope)
 assert.throws(()=>projectOutput(w,locked).inspect('future.ts'),/授权清单/)
})
