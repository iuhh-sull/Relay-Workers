import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID,createHash} from 'node:crypto'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js'
import {plugin} from '../demo/helpers.mjs'
import {ptyFixture,until} from '../UI-01/pty-fixture.mjs'
const exec=promisify(execFile)
const tools=[
 ['read_file',{path:'calc.py'}],
 ['edit_file',{path:'calc.py',old_text:'print(1)',new_text:'print(6*7)'}],
 ['run',{command:'python3 calc.py',seconds:5}]
]
test('受限 MCP 带副本派单，浏览器核对，官方 CLI 实际读取、编辑、执行与回收，原文件不变',{timeout:45000},async t=>{
 const f=await ptyFixture(t,false,(n,answer)=>{
  const item=tools[n-1]
  if(!item)return answer('已在隔离副本运行 calc.py')
  const [name,args]=item
  return answer('',{type:'custom_tool_call',id:'ctc_'+randomUUID(),call_id:'call_'+randomUUID(),status:'completed',
    namespace:'functions',name:'exec',input:'text(await tools.mcp__box__'+name+'('+JSON.stringify(args)+'))'})
 })
 const state=f.api.state,root=path.dirname(state)
 const env={HOME:root,LOCALAPPDATA:root,USERPROFILE:root,TMPDIR:root,PATH:process.env.PATH}
 fs.copyFileSync(path.join(root,'profiles.json'),path.join(state,'profiles.json'))
 const dir=path.join(state,'inbox','unit')
 fs.mkdirSync(dir,{recursive:true})
 fs.writeFileSync(path.join(dir,'calc.py'),'print(1)\n')
 fs.writeFileSync(path.join(dir,'.gitignore'),'excluded.txt\n')
 fs.writeFileSync(path.join(dir,'excluded.txt'),'excluded-content')
 const {stdout}=await exec(process.execPath,[path.join(plugin,'client.mjs'),'prepare','claude-code','--mode','live',
   '--access','dispatch','--provider','fixture','--model','gpt-6.3-astra','--copy','exec','--bundle','unit','--confirm'],{cwd:root,env})
 const grant=JSON.parse(stdout)
 assert.equal(grant.file_count,1)
 const conf=JSON.parse(fs.readFileSync(grant.config)).mcpServers['relay-restricted']
 const client=new Client({name:'copy-handoff',version:'1'})
 try{
  await client.connect(new StdioClientTransport({...conf,env,cwd:root,stderr:'pipe'}))
  const call=async(name,args)=>{
   const res=await client.callTool({name,arguments:args})
   assert.ok(!res.isError,res.content[0].text)
   return JSON.parse(res.content[0].text)
  }
  const job=await call('worker_spawn',{task:'修改程序输出并用 Python 测试',operation_id:randomUUID(),expected_version:0})
  f.track(job.job_id)
  assert.equal(f.requests.length,0)
  const {page}=await f.open('客户端交接')
  await page.click('#content [data-do=confirm]')
  await page.click('#submit')
  await until(()=>f.record().status==='answered',18000)
  const record=f.record()
  const reply=await call('worker_result',{job_id:job.job_id})
  assert.match(reply.result.answer,/calc.py/)
  assert.equal(fs.readFileSync(path.join(f.work,'calc.py'),'utf8'),'print(6*7)\n')
  assert.equal(fs.readFileSync(path.join(dir,'calc.py'),'utf8'),'print(1)\n')
  assert.equal(fs.existsSync(path.join(f.work,'excluded.txt')),false)
  const finished=record.result.evidence.filter(row=>row.state==='finished')
  assert.deepEqual(finished.map(row=>row.tool),['read_file','edit_file','run'])
  const evidence=finished.at(-1)
  assert.equal(evidence.code,0)
  assert.equal(evidence.stdout.trim(),'42')
  const patch=fs.readFileSync(path.join(state,'jobs',job.job_id,'turns',String(record.reply),'changes.patch'))
  assert.equal(createHash('sha256').update(patch).digest('hex'),record.result.patch_sha256)
  assert.match(patch.toString(),/\+print\(6\*7\)/)
  assert.deepEqual(f.errors,[])
  t.diagnostic('真实 PTY '+f.pid()+' · Python 退出码 '+evidence.code+' · '+record.result.patch_sha256)
 }finally{await client.close()}
})
