import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {bytes,fields,sha} from './extension-fixture.mjs'

const {outputFiles}=await build({entryPoints:['frontend/components/task-notes.ts'],
  bundle:true,write:false,format:'esm',target:'es2022',platform:'browser'})
const ui=await import('data:text/javascript;base64,'+Buffer.from(outputFiles[0].contents).toString('base64'))
const copy=(data=bytes,relative_path=fields.resource)=>({file:'SKILL.md',relative_path,data:data.toString('base64')})

function setup(t,body=bytes){
  const parts=Object.fromEntries(['#taskProject','#taskNoteLookup','#taskNoteHint','#taskNoteChoices'].map(s=>
    [s,{isConnected:true,value:'example',replaceChildren(){this.innerHTML=''}}]))
  const current={assistant_id:'default',provider:'demo',access:'read',role:'general'}
  let checked=[]
  const form={elements:{namedItem:name=>({value:current[name],addEventListener(){}})},
    querySelector:s=>parts[s],querySelectorAll:()=>checked.map(id=>({dataset:{taskNote:id}}))}
  const queries=[],entries=[],grants=[]
  function add(id){
    const manifest={id,files:[fields.resource],sha256:sha(body),kind:'skill',version:'1.0.0',
      scripts:[],dependencies:[],permissions:['read'],source:'project'}
    const digest=sha(JSON.stringify(manifest))
    entries.push({manifest,enabled:true,generation:2,digest})
    grants.push({scope:{project:'example',provider:'demo',source:'project',tool:id,resource:fields.resource,
      purpose:'task-instructions',operation:'read',digest},id:'grant-'+id,status:'active',effective:true,expiresAt:Date.now()+60000})
  }
  t.mock.method(globalThis,'fetch',async(_,opts)=>{
    const query=JSON.parse(opts.body)
    queries.push(query)
    assert.equal(query.op,'list')
    const items=query.action==='local_extensions'?entries:grants
    return Response.json({version:1,assistant_id:'default',items})
  })
  const clear=ui.wireTaskNotes(form)
  return {current,entries,grants,queries,clear,add,project:parts['#taskProject'],lookup:parts['#taskNoteLookup'],
    panel:parts['#taskNoteChoices'],hint:parts['#taskNoteHint'],choose:(...ids)=>checked=ids,
    submit:(files=[],fields=current)=>ui.chosenNotes(form,files,fields)}
}

test('普通新建、仅归组与未勾选状态不额外获取授权，也不会把项目字段混入 FormData',async t=>{
  const f=setup(t)
  assert.doesNotMatch(ui.taskNotesFields(),/\bname=/)
  f.project.value=''
  assert.deepEqual(await f.submit(),{})
  f.project.value=' Alpha_9-2 '
  assert.deepEqual(await f.submit([copy()]),{project_id:'Alpha_9-2'})
  f.project.value='invalid/path'
  await assert.rejects(f.submit(),/项目编号/)
  f.project.value='a'.repeat(65)
  await assert.rejects(f.submit(),/项目编号/)
  f.project.value='example'
  f.current.access='text'
  f.clear()
  assert.equal(f.lookup.disabled,true)
  await f.lookup.onclick()
  assert.equal(f.queries.length,0)
  f.current.access='read'
  f.add(fields.id)
  await f.lookup.onclick()
  assert.equal(f.queries.length,2)
  assert.doesNotMatch(f.panel.innerHTML,/\bchecked\b|\bname=/)
  assert.deepEqual(await f.submit([copy()]),{project_id:'example'})
  assert.equal(f.queries.length,2)
})

test('精确匹配授权，拒绝缺少、错位、多余范围，未启用、过期、待批或无效回执不列入',async t=>{
  const f=setup(t)
  f.add('allowed')
  for(const [i,scope] of [{project:'else'},{provider:'else'},{purpose:'other'},{tool:'else'},{resource:'SKILL.md'},
    {operation:'write'},{source:'external'},{digest:'a'.repeat(64)},{extra:'extra'}].entries()){
    f.add('wrong-scope-'+i)
    Object.assign(f.grants.at(-1).scope,scope)
  }
  for(const [id,changes] of [['pending',{status:'pending'}],['inactive',{effective:false}],['expired',{expiresAt:Date.now()-1}]]){
    f.add(id)
    Object.assign(f.grants.at(-1),changes)
  }
  f.add('disabled')
  f.entries.at(-1).enabled=false
  f.add('scripts')
  f.entries.at(-1).manifest.scripts=['run']
  await f.lookup.onclick()
  assert.deepEqual([...f.panel.innerHTML.matchAll(/data-task-note="([^"]+)"/g)].map(m=>m[1]),['allowed'])
  f.choose('pending')
  await assert.rejects(f.submit([copy()]),/重新查找/)
  f.current.assistant_id='wrong'
  await f.lookup.onclick()
  assert.match(f.hint.textContent,/记录不匹配/)
  assert.equal(f.panel.innerHTML,'')
})

test('勾选后只接受精确路径和原始字节，提交前复核授权、世代、站点和助手',async t=>{
  const f=setup(t)
  f.add(fields.id)
  await f.lookup.onclick()
  f.choose(fields.id)
  await assert.rejects(f.submit([copy(bytes,'Docs/SKILL.md')]),/相对路径/)
  await assert.rejects(f.submit([copy(),copy()]),/相对路径/)
  await assert.rejects(f.submit([copy(Buffer.from(bytes.toString().replace('\r\n','\n')))]),/摘要不符/)
  for(const change of [{assistant_id:'other'},{provider:'other'},{access:'write'}])
    await assert.rejects(f.submit([copy()],{...f.current,...change}),/重新查找/)
  assert.equal(f.queries.length,2)
  assert.deepEqual(await f.submit([copy()]),{project_id:'example',instruction_ids:[fields.id]})
  assert.equal(f.queries.length,4)
  assert.ok(!JSON.stringify(f.queries).includes(bytes.toString('base64')))
  f.entries[0].generation++
  await assert.rejects(f.submit([copy()]),/重新查找/)
  await f.lookup.onclick()
  f.grants[0].id='new-grant'
  await assert.rejects(f.submit([copy()]),/重新查找/)
  await f.lookup.onclick()
  f.grants[0].status='revoked'
  await assert.rejects(f.submit([copy()]),/重新查找/)
})

test('单项 32 KiB、总计 64 KiB 与 16 项上限按选中说明计算，拒绝重复编号',async t=>{
  const body=Buffer.alloc(32768,65)
  const f=setup(t,body)
  const ids=Array.from({length:17},(_,i)=>'note-'+i)
  ids.forEach(f.add)
  await f.lookup.onclick()
  f.choose(...ids)
  await assert.rejects(f.submit([copy(body)]),/16/)
  f.choose(ids[0],ids[0])
  await assert.rejects(f.submit([copy(body)]),/重新查找/)
  f.choose(...ids.slice(0,2))
  assert.deepEqual((await f.submit([copy(body)])).instruction_ids,ids.slice(0,2))
  f.choose(...ids.slice(0,3))
  await assert.rejects(f.submit([copy(body)]),/64 KiB/)
  for(const n of [0,32769,33000])await assert.rejects(f.submit([copy(Buffer.alloc(n))]),/32 KiB/)
})
