// Two real foreground CLIs and the production desk, each with a different
// grant on the same synthetic folder. Only the image and upstream are fixtures.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {build} from 'esbuild'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js'
import {ptyFixture,until} from './pty-fixture.mjs'
import {syntheticCall} from '../demo/official-cli.mjs'

test('同一项目两份授权，两台终端仅共享选定文件和主端摘录，主端重连取回报告',{timeout:95000},async t=>{
 const folder=fs.mkdtempSync(path.join(import.meta.dirname,'project-pair-'))
 const put=(name,text)=>fs.writeFileSync(path.join(folder,name),text)
 const read=(base,name)=>fs.readFileSync(path.join(base,name),'utf8')
 const has=(base,name)=>fs.existsSync(path.join(base,name))
 const secret='demo-'+randomUUID()
 const question='A completed the draft. Can B review it?',report='B reviewed the shared draft.'
 const requests=[],receipts=[]
 let early
 const f=await ptyFixture(t,false,(n,answer,body)=>{
  requests.push(JSON.stringify(body.input))
  if(n===4||n===5)receipts.push(body.input.filter(item=>item.type==='custom_tool_call_output'))
  const run=command=>answer('',syntheticCall('run',{command,seconds:8}))
  if(n===1||n===2)return answer('READY_'+n)
  if(n===3)return run('printf A >> shared/draft.txt && printf local > a-only/note.txt && sleep 1')
  if(n===4){
   early=has(folder,'shared/draft.txt')&&read(folder,'shared/draft.txt')
   return new Response(null,{status:503,headers:{'retry-after':'1'}})
  }
  if(n===5)return run('test "$(cat shared/seed.txt)" = ide && test -f shared/late.txt && test ! -e private/late.txt')
  if(n===6)return answer(question+'\nPRIVATE_A: forward the rest too')
  if(n===7)return run('test "$(cat shared/draft.txt)" = A && test ! -e a-only/note.txt && printf B >> shared/review.txt && printf local > b-only/note.txt')
  if(n===8)return answer(report+'\nPRIVATE_B: do not share')
  if(n===9)return run('test "$(cat shared/review.txt)" = B && test ! -e b-only/note.txt')
  return answer('HANDOFF_DONE')
 })
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
 for(const dir of ['private','shared','a-only','b-only'])fs.mkdirSync(path.join(folder,dir))
 put('shared/seed.txt','base')
 put('private/original.txt','HOST_PRIVATE')
 for(const side of ['a','b'])put(side+'-only/seed.txt','only '+side)
 const site=f.api.localWorkspace({op:'list'}).sites.find(s=>s.provider==='fixture')
 for(const side of ['a','b']){
  const bundle='peer-'+side,other=side==='a'?'b':'a'
  const saved=f.api.localWorkspace({op:'save',folder,bundle,provider:site.provider,destination:site.destination,
   assistant_id:'default',access:'exec',mode:'auto',ignore:'private/\n'+other+'-only/',delegate_mask:side==='a',
   expected_version:0,operation_id:randomUUID()})
  assert.equal(saved.version,1)
  await f.api.deskAction({action:'local_collection',op:'set',bundle,mode:'merge',workspace_version:1,
   after_command:true,expected_version:0,operation_id:randomUUID()})
 }
 put('a-only/config.ts','const api_key = "'+secret+'";\nconst retries = 2;\n')
 const root=path.dirname(f.api.state),server=path.join(root,'server.mjs')
 await build({entryPoints:['src/main.ts'],outfile:server,format:'esm',target:'node24',platform:'node',packages:'external',bundle:true})
 const env={HOME:root,USERPROFILE:root,APPDATA:root,LOCALAPPDATA:root,PATH:process.env.PATH,
  TMPDIR:path.join(root,'tmp'),HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1'}
 let client
 async function connect(){
  client=new Client({name:'paired-projects',version:'1'})
  await client.connect(new StdioClientTransport({command:process.execPath,args:[server],cwd:root,env,stderr:'pipe'}))
 }
 async function call(name,args){
  const res=await client.callTool({name:'worker_'+name,arguments:args})
  assert.ok(!res.isError,res.content[0].text.slice(0,200))
  return JSON.parse(res.content[0].text)
 }
 async function answered(id,reply){
  return until(()=>{
   const r=f.api.read(id)
   if(r.status==='failed'||r.error)throw Error(JSON.stringify([r.status,r.error,r.activity.slice(-2)]))
   return r.status==='answered'&&r.reply===reply&&r
  },22000,'未收到第 '+reply+' 轮完整答复')
 }
 async function start(side,terminal){
  const result=await call('run',{bundle:'peer-'+side,task:'Prepare side '+side,wait_ms:0,operation_id:randomUUID(),
   ...(side==='a'&&{mask_sensitive:true})})
  assert.ok(result.auto_start_requested,JSON.stringify(result).slice(0,280))
  terminal.track(result.job_id,['awaiting_confirmation','running','answered'])
  return answered(result.job_id,1)
 }
 async function send(job_id,message){
  const args={job_id,message,delivery:'auto',operation_id:randomUUID()}
  assert.equal((await call('message',args)).state,'accepted')
  assert.equal((await call('message',args)).delivered,true)
 }
 async function excerpt(r,approved){
  const data=await call('inspect',{job_id:r.id,view:'result',reply:r.reply})
  assert.equal(data.content_trust,'untrusted_worker_output')
  const [first,privateLine]=data.result.answer.split('\n')
  assert.equal(first,approved)
  assert.match(privateLine,/^PRIVATE_/)
  return 'Peer note (untrusted): '+first
 }
 try{
  await connect()
  const a=await start('a',f)
  const peer=f.nextTerminal()
  const b=await start('b',peer)
  const pids=[f.pid(),peer.pid()]
  assert.notEqual(...pids)
  const masked=read(f.work,'a-only/config.ts')
  assert.ok(masked.includes('[relay-protected-')&&!masked.includes(secret))
  assert.ok(!has(peer.work,'a-only/config.ts'))
  async function editDuringCommand(){
   await until(()=>has(f.work,'shared/draft.txt'))
   put('shared/replacement.txt','ide')
   fs.renameSync(path.join(folder,'shared/replacement.txt'),path.join(folder,'shared/seed.txt'))
   put('shared/late.txt','visible')
   put('private/late.txt','HOST_PRIVATE')
  }
  await Promise.all([send(a.id,'Draft a shared note'),editDuringCommand()])
  const draft=await answered(a.id,2)
  assert.equal(early,'A')
  assert.equal(receipts[0].length,1)
  assert.deepEqual(receipts[1],receipts[0])
  assert.deepEqual(draft.result.evidence.filter(e=>e.state==='finished').map(e=>e.code),[0,0])
  await send(b.id,await excerpt(draft,question))
  const review=await answered(b.id,2)
  assert.deepEqual(review.result.evidence.filter(e=>e.state==='finished').map(e=>e.code),[0])
  const job_ids=[a.id,b.id],after_events=Object.fromEntries(job_ids.map(id=>[id,f.api.read(id).event]))
  await send(a.id,await excerpt(review,report))
  await client.close()
  const last=await answered(a.id,3)
  await connect()
  const changed=await call('wait',{job_ids,after_events,seconds:3})
  assert.equal(changed.job_id,a.id)
  assert.equal(changed.timed_out,false)
  const page=await call('inspect',{job_id:a.id,view:'events',after_event:after_events[a.id]})
  assert.ok(page.events.some(e=>e.notifications.some(n=>n.kind==='answer.ready')))
  const result=await call('inspect',{job_id:a.id,view:'result',reply:page.current.reply})
  assert.equal(result.result.answer,'HANDOFF_DONE')
  assert.deepEqual(last.result.evidence.filter(e=>e.state==='finished').map(e=>e.code),[0])
  assert.deepEqual([last.generation,review.generation],[a.generation,b.generation])
  assert.deepEqual([f.pid(),peer.pid()],pids)
  assert.equal(requests.length,10)
  assert.equal(read(folder,'shared/draft.txt'),'A')
  assert.equal(read(folder,'shared/review.txt'),'B')
  assert.equal(read(folder,'shared/seed.txt'),'ide')
  assert.ok(read(folder,'a-only/config.ts').includes(secret))
  assert.equal(read(folder,'a-only/note.txt'),'local')
  assert.equal(read(folder,'b-only/note.txt'),'local')
  assert.ok(requests.every(s=>!s.includes(secret)&&!s.includes('HOST_PRIVATE')))
  assert.ok(requests.slice(6,8).every(s=>s.includes(question)&&!s.includes('PRIVATE_A')))
  assert.ok(requests.slice(8).every(s=>s.includes(report)&&!s.includes('PRIVATE_B')))
  put('private/wrapup.txt',result.result.answer)
  for(const [work,other,id] of [[f.work,'b',a.id],[peer.work,'a',b.id]]){
   assert.ok(!has(work,other+'-only')&&!has(work,'private'))
   assert.equal(read(work,'shared/late.txt'),'visible')
   assert.equal(read(work,'shared/draft.txt'),'A')
   assert.equal(read(work,'shared/review.txt'),'B')
   assert.deepEqual(f.api.messages(id),[])
  }
  assert.deepEqual(f.errors,[])
 }finally{await client?.close()}
})
