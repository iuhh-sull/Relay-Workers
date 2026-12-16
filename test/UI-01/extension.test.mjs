import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {build} from 'esbuild'
import {bytes,fields,isolated,sha} from './extension-fixture.mjs'

const {outputFiles}=await build({entryPoints:['frontend/components/extension-notes.ts'],
  bundle:true,write:false,format:'esm',target:'es2022',platform:'browser'})
const ui=await import('data:text/javascript;base64,'+Buffer.from(outputFiles[0].contents).toString('base64'))
const file=(body=bytes,name='SKILL.md')=>new File([body],name)
const assistant_id='default'
const entry=async()=>({manifest:await ui.noteManifest(file(),fields),enabled:true,digest:'b'.repeat(64),generation:2})
const request=(action,op,extra={})=>({action,op,assistant_id,...extra})
const write=(action,op,expectedVersion,extra)=>request(action,op,{operationId:randomUUID(),expectedVersion,...extra})

test('以原始字节计算摘要，清单只含明确元数据，正文与附加权限均不发送',async()=>{
  for(const kind of ['skill','rules']){
    const m=await ui.noteManifest(file(),{...fields,kind,permissions:['write'],scripts:['run'],network:['*'],source:'override'})
    assert.deepEqual(m,{id:fields.id,kind,version:fields.version,source:'project',description:fields.description,
      sha256:sha(bytes),files:[fields.resource],permissions:['read'],dependencies:[],scripts:[],environment:[],tools:[],network:[],paths:[],components:[]})
    assert.doesNotMatch(JSON.stringify(m),/示例正文|5729|override/)
  }
})

test('无效编码、空白、非 Markdown、多余路径、危险文件及大文件在预览前拦截',async()=>{
  for(const f of [file('  '),file(''),file('first\rsecond'),file('ab\u0000cd'),file(new Uint8Array([0xff])),file(bytes,'SKILL.txt'),file('x'.repeat(32769))])
    await assert.rejects(ui.noteManifest(f,fields))
  assert.match((await ui.noteManifest(file('x'.repeat(32768)),fields)).sha256,/^[a-f0-9]{64}$/)
  for(const resource of ['/docs/SKILL.md','docs/../SKILL.md','docs//SKILL.md','dir\\SKILL.md','dir/.env/SKILL.md',
      'dir/auth/SKILL.md','docs/OTHER.md','*.md','x'.repeat(179)+'/SKILL.md'])
    await assert.rejects(ui.noteManifest(file(),{...fields,resource}))
  for(const extra of [{kind:'plugin'},{version:'latest'},{id:'bad id'}])
    await assert.rejects(ui.noteManifest(file(),{...fields,...extra}))
})

test('授权限项目、单站、固定清单与读取用途，其他适配器不出现项目说明入口',async()=>{
  const item=await entry()
  const m=item.manifest
  assert.deepEqual(ui.noteScope(item,'bundle','demo'),{project:'bundle',provider:'demo',source:'project',
    purpose:'task-instructions',tool:fields.id,operation:'read',resource:fields.resource,digest:item.digest})
  for(const bad of ['*','/a','..','docs/','abc:1',''])assert.throws(()=>ui.noteScope(item,bad,'demo'))
  assert.throws(()=>ui.noteScope(item,'bundle','*'))
  for(const extra of [{scripts:['s']},{files:[fields.resource,'other.md']},{permissions:['write']},
    {dependencies:['d']},{kind:'mcp'},{kind:'hook'},{kind:'plugin'}]){
    const changed={...item,manifest:{...m,...extra}}
    assert.throws(()=>ui.noteScope(changed,'bundle','demo'))
    assert.doesNotMatch(ui.noteAvailability(changed),/data-do="requestGrant"/)
  }
  assert.match(ui.noteAvailability({...item,reason:'<img src=x>'}),/&lt;img/)
})

test('真实本地登记、批准与独立加载核对项目说明，跨站、附件、过期版本及撤销均不复用',async t=>{
  const {api}=await isolated(t)
  const call=api.deskAction
  const manifest=await ui.noteManifest(file(),fields)
  const preview=await call(request('local_extensions','preview',{manifest}))
  assert.equal(preview.digest,sha(JSON.stringify(manifest)))
  assert.notEqual(preview.digest,manifest.sha256)
  const stage=await call(write('local_extensions','stage',0,{manifest}))
  assert.equal(stage.item.enabled,false)
  const {item}=await call(write('local_extensions','enable',1,{id:fields.id}))
  const scope=ui.noteScope(item,'bundle','demo')
  const ctx={assistant_id,project:'bundle',provider:'demo',purpose:'task-instructions'}
  const files=new Map([[fields.resource,bytes]])
  const create=(bundle)=>api.prepareJob(randomUUID(),api.jobInput.parse({task:'检查说明',bundle,
    provider:'demo',classification:'approved-copy',approved_providers:['demo'],workspace:'isolated-copy',
    tools:['filesystem'],file_access:'read'}),'demo',files)
  const grant=await call(write('local_permissions','request',0,{scope,expiresAt:Date.now()+60000}))
  assert.equal(grant.item.status,'pending')
  assert.equal(api.loadInstructions(ctx,files).text,'')
  const approval=await call(write('local_permissions','approve',1,{id:grant.item.id,scope}))
  assert.equal(approval.item.status,'active')
  assert.equal(create(undefined).context.extensions,undefined)
  assert.match(create('bundle').context.extensions.text,/示例正文/)
  for(const extra of [{provider:'other'},{project:'other'},{assistant_id:'other'},{purpose:'other'}])
    assert.equal(api.loadInstructions({...ctx,...extra},files).text,'')
  assert.match(api.loadInstructions(ctx,new Map([[fields.resource,Buffer.from('改动')]])).issues[0].reason,/哈希/)
  const {receipts}=api.loadInstructions(ctx,files)
  assert.equal(receipts.length,1)
  api.checkInstructionReceipts(ctx,receipts)
  await call(write('local_permissions','revoke',2,{id:grant.item.id,scope}))
  assert.throws(()=>api.checkInstructionReceipts(ctx,receipts))
  assert.equal(api.loadInstructions(ctx,files).text,'')
  await call(write('local_extensions','stage',2,{manifest:{...manifest,version:'1.0.1'}}))
  await assert.rejects(call(write('local_extensions','enable',2,{id:fields.id})),/版本已变化/)
})

test('权限上限屏蔽站点，申请前复核扩展与授权版本，失效时不提交',async t=>{
  const item=await entry(),writes=[]
  let state='normal',step
  const ctx={assistant_id,version:2,dialog:(title,html,button,submit)=>{step={title,html,button,submit}},refresh(){}}
  t.mock.method(globalThis,'fetch',async(_,opts)=>{
    const v=JSON.parse(opts.body)
    if(v.action==='local_extensions')return Response.json({assistant_id,version:state==='changed'?3:2,item})
    if(v.action==='local_assistant_ceiling')return Response.json({assistant_id,
      policy:{providers:state==='site'?['other']:['demo'],max_access:state==='text'?'text':'read'},
      sites:[{id:'demo',site:'demo.example.invalid'},{id:'other',site:'other.example.invalid'}]})
    if(v.op==='list')return Response.json({assistant_id,version:17,items:[]})
    writes.push(v)
    return Response.json({assistant_id,version:18,item:{scope:v.scope,id:'g',status:'pending',expiresAt:v.expiresAt}})
  })
  await ui.noteGrant(ctx,item)
  assert.doesNotMatch(step.html,/other.example.invalid/)
  await assert.rejects(step.submit({project:'test',provider:'other'}),/站点/)
  await step.submit({project:'test',provider:'demo'})
  const expiry={expiresAt:new Date(Date.now()+600000).toISOString()}
  await assert.rejects(step.submit({expiresAt:''}),/到期/)
  state='site'
  await assert.rejects(step.submit(expiry),/站点/)
  state='changed'
  await assert.rejects(step.submit(expiry),/扩展版本/)
  state='text'
  await assert.rejects(step.submit(expiry),/仅允许文字/)
  assert.equal(writes.length,0)
  state='normal'
  await step.submit(expiry)
  assert.equal(writes.length,1)
  assert.equal(writes[0].op,'request')
  assert.equal(writes[0].expectedVersion,17)
  assert.equal(writes[0].scope.digest,item.digest)
  assert.equal(step.button,undefined)
  assert.match(step.title,/待本人批准/)
})

test('加载器接受 LF 和 CRLF 原字节，拒绝同文换行改写、孤立回车和非文本控制字符',async t=>{
  const {api}=await isolated(t)
  const ctx={assistant_id,project:'bundle',provider:'demo',purpose:'task-instructions'}
  const call=api.deskAction
  let version=0,grantVersion=0
  for(const [i,separator] of ['\n','\r\n','\r','\v','\f','\x1b','\x00'].entries()){
    const body=Buffer.from('说明甲'+separator+'说明乙')
    const id='note-'+i
    const manifest={id,version:'1.0.0',kind:'rules',source:'project',description:'示例',
      sha256:sha(body),files:[fields.resource],permissions:['read']}
    await call(write('local_extensions','stage',version++,{manifest}))
    const {item}=await call(write('local_extensions','enable',version++,{id}))
    const scope=ui.noteScope(item,'bundle','demo')
    const grant=await call(write('local_permissions','request',grantVersion++,{scope,expiresAt:Date.now()+60000}))
    await call(write('local_permissions','approve',grantVersion++,{scope,id:grant.item.id}))
    const load=content=>api.loadInstructions(ctx,new Map([[fields.resource,content]]))
    const loaded=load(body)
    if(i<2){
      assert.equal(loaded.receipts.length,1)
      assert.equal(loaded.receipts[0].sha256,sha(body))
      assert.ok(loaded.text.endsWith(body.toString()))
      assert.match(load(Buffer.from('说明甲'+(i?'\n':'\r\n')+'说明乙')).issues[0].reason,/哈希/)
    }else{
      assert.equal(loaded.text,'')
      assert.match(loaded.issues[0].reason,/UTF-8 纯文本/)
    }
    await call(write('local_extensions','disable',version++,{id}))
  }
})
