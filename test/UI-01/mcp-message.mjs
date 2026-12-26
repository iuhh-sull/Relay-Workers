// Temporary MCP stdio process + real CLI. The separately hosted fixture
// replaces only the sandbox launcher and network adapter, never the FIFO.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {build} from 'esbuild'
import Ajv from 'ajv'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js'
import {ptyFixture,until} from './pty-fixture.mjs'

test('只用工作区和要求派单，经 MCP 一次追问并获取真实终端回执，重复操作、接续及回收共用原任务',{timeout:30000},async t=>{
 const f=await ptyFixture(t,false,async(n,answer)=>answer('DELIVERY_'+n))
 const folder=fs.mkdtempSync(path.join(import.meta.dirname,'project-mcp-'))
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
 fs.writeFileSync(path.join(folder,'base.txt'),'one')
 const provider='fixture',bundle='message-intent'
 const root=path.dirname(f.api.state),server=path.join(root,'server.mjs')
 // Bundle dependencies as in build.mjs. Reopening node_modules across the WSL
 // mount for each child process can consume the entire 30s delivery check.
 await build({entryPoints:['src/main.ts'],outfile:server,format:'esm',target:'node24',platform:'node',bundle:true,
   define:{RELAY_REHEARSAL:'false'},minify:true,
   banner:{js:"import {createRequire} from 'node:module';import {fileURLToPath as toPath} from 'node:url';import {dirname as dirOf} from 'node:path';const require=createRequire(import.meta.url),__filename=toPath(import.meta.url),__dirname=dirOf(__filename);"}})
 const client=new Client({name:'followup-fixture',version:'1'})
 const env={HOME:root,USERPROFILE:root,APPDATA:root,LOCALAPPDATA:root,PATH:process.env.PATH,
  TMPDIR:path.join(root,'tmp'),HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1'}
 const transport=new StdioClientTransport({command:process.execPath,args:[server],cwd:root,env,stderr:'pipe'})
 try{
  await client.connect(transport)
  const tools=(await client.listTools()).tools
  const ajv=new Ajv({strict:false,validateFormats:false})
  const schemas=new Map()
  const call=async(name,args,fail=false)=>{
   const key='worker_'+name
   if(!schemas.has(key))schemas.set(key,ajv.compile(tools.find(tool=>tool.name===key).inputSchema))
   const check=schemas.get(key)
   assert.ok(check(args),JSON.stringify(check.errors))
   const result=await client.callTool({name:key,arguments:args})
   assert.equal(!!result.isError,fail,result.content[0].text.slice(0,240))
   return JSON.parse(result.content[0].text)
  }
  const args={task:'Read this project',folder,bundle,wait_ms:0,operation_id:randomUUID()}
  const task=await call('run',args)
  assert.equal(task.project_configured,true)
  assert.equal(task.auto_start_requested,true)
  f.track(task.job_id)
  const ref={job_id:task.job_id},input={...ref,message:'Check the seed',delivery:'auto'}
  const entry=await call('message',input)
  assert.equal(entry.state,'accepted')
  assert.equal(entry.delivered,true)
  assert.equal((await call('message',input)).operation_id,entry.operation_id)
  const operation_id=entry.operation_id
  assert.equal((await call('message',{...input,operation_id,expected_version:task.event})).state,'accepted')
  await call('message',{...input,operation_id,message:'Conflicting content'},true)
  assert.equal((await call('message',{...ref,op:'receipt',operation_id})).delivered,true)
  await until(()=>f.record().status==='answered'&&f.requests.length===2)
  assert.equal((await call('run',args)).job_id,task.job_id)
  fs.writeFileSync(path.join(folder,'fresh.py'),'print(23)')
  const next=await call('continue',{...ref,message:'Conclude the work'})
  assert.equal(next.state,'accepted')
  assert.equal(next.project_sync?.state,'done',JSON.stringify(next.project_sync))
  assert.equal(next.project_sync.added,1)
  assert.equal(next.job_id,task.job_id)
  await until(()=>f.record().status==='answered'&&f.requests.length===3)
  const result=await call('collect',ref)
  assert.equal(result.answer,'DELIVERY_3')
  assert.deepEqual(f.requests.slice(1),['Check the seed','Conclude the work'])
  assert.deepEqual(f.api.messages(task.job_id),[])
  assert.deepEqual(f.errors,[])
 }finally{await client.close()}
})
