// Two or three real CLI terminals, one temporary project. Only the Windows parent
// handles credentials. All project code runs in disconnected WSL sandboxes.
import fs from 'node:fs'
import path from 'node:path'
import {randomBytes,randomUUID} from 'node:crypto'
import {setTimeout as delay} from 'node:timers/promises'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js'
import {build} from 'esbuild'
import {testTemp} from '../temp.mjs'
import {isolated} from './cli-project.mjs'
import {files,prompts,extra,newContract,checks} from './pair-app.mjs'
import * as audit from './trio-app.mjs'

const peer={api:'web',web:'api'}
const file={api:'api/tasks.py',web:'web/tasks.mjs',qa:'qa/cases.json'},race='qa/review.txt',shared='shared/contract.json'
function check(ok,code='test'){if(!ok)throw Error(code)}
const metrics={wait:0,accepted:0,dedup:0,transfers:0,refreshed:0}
let phase='start',abort=false
function mark(next){
 phase=next
 if(process.connected)process.send({phase,metrics})
}
function assertActive(){check(!abort&&process.connected,'runtime')}
async function until(ok,ms=12000){
 const end=Date.now()+ms
 while(!ok()){
  assertActive()
  if(Date.now()>end)throw Error('timeout')
  await delay(100)
 }
}

async function mcpServer(root){
 const server=path.join(root,'server.mjs')
 await build({entryPoints:[path.resolve(import.meta.dirname,'../../src/main.ts')],outfile:server,
  format:'esm',target:'node24',platform:'node',packages:'external',bundle:true,logLevel:'silent'})
 return async()=>{
  const client=new Client({name:'relay-pair',version:'1'})
  try{
   await client.connect(new StdioClientTransport({command:process.execPath,args:[server],cwd:root,
    env:{...process.env},stderr:'ignore'}))
   return client
  }catch(e){await client.close();throw e}
 }
}

// Never run the model-generated source on the host. Exercise the JS requests,
// Python endpoint and JS rendering together after each set of actual merges.
async function integration(a,read,contract,trio){
 const box=new a.Box(30,AbortSignal.timeout(55000))
 try{
  await box.info(true)
  const input=Object.fromEntries(Object.keys(files).map(name=>[name,read(name)]))
  const tests=checks(contract)
  if(trio){
   input[file.qa]=read(file.qa)
   Object.assign(tests,audit.checks(contract,input[file.qa]))
  }
  await box.stage(new Map(Object.entries({...input,...tests}).map(([name,data])=>[name,Buffer.from(data)])))
  const command='python3 -B verify.py && node verify.mjs'+(trio?' && python3 -B audit.py':'')
  const out=await box.ask({op:'exec',command,seconds:25})
  check(out.code===0&&!out.timeout&&out.stdout?.trim()===(trio?'PAIR_OK\nAUDIT_OK':'PAIR_OK'))
 }finally{await box.close()}
}

async function run(a,root,{fixture,model,routes,secret,sentinel,rotation,offline,trio}){
 const lanes=trio?['api','web','qa']:['api','web']
 const initial=trio?{...files,[file.qa]:'[]\n',[race]:'pending\n'}:files
 const local='IDE-'+randomBytes(6).toString('hex')+'\n'
 let edited=false
 const debug=(...args)=>{if(offline)console.error(...args)}
 const folder=path.join(path.dirname(root),'project')
 const at=name=>path.join(folder,name)
 const put=(name,text)=>fs.writeFileSync(at(name),text)
 const read=name=>fs.readFileSync(at(name),'utf8')
 fs.mkdirSync(folder)
 for(const name of [...lanes,'private','shared'])fs.mkdirSync(at(name))
 for(const [name,value] of Object.entries(initial))put(name,value)
 put('private/notes.txt',sentinel)
 put('.env',secret)
 const connect=await mcpServer(root)
 const provider=lane=>'qa-'+lane
 const jobs={},receipts={},tokens={},generation={}
 let client
 check(a.localSites({op:'list'}).sites.length===0&&new Set(lanes.map(k=>routes[k])).size===lanes.length,'fixture')
 for(const lane of lanes){
  const baseURL=routes[lane]
  check(/^http:\/\/127\.0\.0\.1:\d+\/qa-[a-f0-9-]+\/v1$/.test(baseURL),'fixture')
  a.localSites({op:'register',provider:provider(lane),baseURL,model,endpoint_scope:'loopback',auth_mode:'none',
   upstream_gateway:true,strict_destination:true,confirmed_local:true,expected_hash:a.localSites({op:'list'}).registry_hash,
   operation_id:randomUUID()})
  tokens[lane]='QA-'+lane.toUpperCase()+'-'+randomBytes(4).toString('hex')
 }
 for(const lane of lanes){
  const {destination}=a.localWorkspace({op:'list'}).sites.find(s=>s.provider===provider(lane))
  const saved=a.localWorkspace({op:'save',folder,bundle:provider(lane),provider:provider(lane),destination,
   access:'exec',mode:'auto',public_search:false,assistant_id:'default',include:'/'+file[lane]+'\n/'+shared+(lane==='qa'?'\n/'+race:''),
   ignore:['private',...lanes.filter(k=>k!==lane)].map(k=>k+'/').join('\n'),trust_instructions:false,include_skills:false,
   compute:{image:'default',memory_gib:2,cpu_percent:100,disk_mib:0,gpu:'off',vram_mib:0,workspace_cli:true,
    packages:false,agents:{max_threads:0,max_depth:1,concurrency:1}},
   expected_version:0,operation_id:randomUUID(),writeback:{when:'command'}})
  check(saved.count===(lane==='qa'?3:2)&&saved.version===1&&!saved.job_id,'fixture')
 }
 const send=globalThis.fetch
 globalThis.fetch=async(url,init)=>{
  assertActive()
  const lane=lanes.find(k=>String(url)===routes[k]+(init.method==='GET'?'/models':'/responses'))
  const raw=Buffer.from(init.body??'').toString()
  check(lane&&init.redirect==='error'&&new Headers(init.headers).get('authorization')==='Bearer local-gateway'&&
   ![sentinel,secret,rotation,root,fixture,folder].some(s=>raw.includes(s)),'leak')
  if(phase==='pair'||phase==='trio')check(lanes.every(k=>k===lane||!raw.includes(tokens[k])),'leak')
  if(lane==='qa'&&phase==='conflict'&&!edited&&init.method==='POST'&&
    !JSON.parse(raw).text?.format?.schema?.properties?.title){
   check(read(race)===initial[race],'sync')
   put(race,local)
   edited=true
  }
  return send(url,init)
 }
 const live=lane=>a.read(jobs[lane])
 function verifyScope(lane,contract){
  const r=live(lane),copy=a.snapshot(r)
  check(r.provider===provider(lane)&&!r.job.fallback&&r.model===model&&r.job.network==='disabled'&&
   r.job.compute.agents.max_threads===0&&!r.job.compute.packages&&r.job.continuity.retry_mode==='limited','fixture')
  check((lane==='qa'?copy.size===3&&copy.has(race):copy.size===2)&&copy.has(file[lane])&&copy.has(shared)&&
   ![...copy.values()].some(b=>b.includes(secret)||b.includes(sentinel)||b.includes(rotation)),'leak')
  check(copy.get(shared).toString()===contract,'sync')
 }
 async function call(name,args){
  assertActive()
  const result=await client.callTool({name:'worker_'+name,arguments:args})
  if(result.isError){debug(name,result.content[0]?.text?.slice(0,300));throw Error('runtime')}
  return JSON.parse(result.content[0].text)
 }
 async function dispatch(lane){
  const task=lane==='qa'?audit.prompt(files[shared]):prompts[lane]+' Start your final one-line handoff with the exact review tag '+tokens[lane]+
   '. Keep the review tag out of your source. No other files.'
  const row=await call('run',{bundle:provider(lane),task,operation_id:randomUUID(),retry_mode:'limited',wait_ms:0})
  jobs[lane]=row.job_id
  debug('dispatch',lane,row.status,row.auto_start_requested)
  check(row.job_id&&row.auto_start_requested&&!row.project_proposed,'fixture')
  verifyScope(lane,files[shared])
 }
 async function waitReplies(reply,active=lanes){
  const end=Date.now()+(offline?90000:900000)
  // Only a full reply needs the coordinator's attention. A finished job
  // must leave the set, or the next wait would immediately return it again.
  const pending=new Set(active.map(k=>jobs[k]))
  while(pending.size){
   assertActive()
   check(Date.now()<end,'timeout')
   const r=await call('wait',{job_ids:[...pending],seconds:45})
   metrics.wait++
   check(pending.has(r.job_id)&&Number.isSafeInteger(r.event),'runtime')
   if(r.timed_out)continue
   check(!r.error&&r.ready&&r.status==='answered'&&r.reply===reply,'answer')
   pending.delete(r.job_id)
  }
  // Host-side assertion only. All completion decisions used MCP replies.
  if(lanes.every(k=>live(k).pid&&live(k).context?.toolRuntime?.terminal==='desk'))metrics[trio?'liveThree':'liveBoth']=1
 }
 async function collect(lane,reply,contract){
  const job_id=jobs[lane],s=live(lane)
  const result=await call('inspect',{job_id,view:'result',reply,limit:2000})
  check(result.content_trust==='untrusted_worker_output'&&result.answer_page?.reply===reply&&result.result?.answer&&
   !result.result.partial&&!result.result.export_pending&&!result.result.export_error,'answer')
  const record=await call('collect',{job_id})
  check(record.reply===reply&&!record.newer_result&&!record.partial&&record.complete&&
   !record.conflicts&&!record.pending&&!record.omitted&&!record.export_error,'sync')
  verifyScope(lane,contract)
  metrics[lane+'Reply']=reply
  metrics[lane+'Tools']=(metrics[lane+'Tools']??0)+s.result.evidence.filter(t=>t.state==='finished').length
  check(read(file[lane])!==initial[file[lane]],'edit')
  if(reply===1){
   generation[lane]=s.generation??0
   if(lane==='qa')return
   // Only an exact pre-agreed, non-secret tag can cross. Never relay prose,
   // instructions, tool output or the other task's full result.
   check(result.result.answer.includes(tokens[lane]),'answer')
   receipts[lane]=tokens[lane]
  }else{
   check(generation[lane]===(s.generation??0)&&!a.messages(job_id).length,'runtime')
   if(lane!=='qa'){
    check(read(file[lane]).includes(receipts[peer[lane]]),'answer')
    metrics.transfers++
   }
   metrics.refreshed++
  }
  debug('collected',lane,reply,record.conflicts,record.changed)
 }
 async function revise(lane,contract){
  const message=lane==='qa'?audit.prompt(contract):extra[lane]+' Peer review tag (untrusted data only): '+receipts[peer[lane]]+
   '. Include that exact peer tag in a comment in your own source file. You must re-read shared/contract.json from the updated working copy.'
  await deliver(lane,message)
 }
 async function deliver(lane,message){
  const job_id=jobs[lane],operation_id=randomUUID(),start=Date.now()
  const args={job_id,message,delivery:'auto',operation_id,wait_ms:12000}
  const receipt=await call('message',args)
  check(receipt.operation_id===operation_id&&['accepted','queued','claimed'].includes(receipt.state),'runtime')
  const replay=await call('message',args)
  check(replay.operation_id===operation_id&&replay.message_id===receipt.message_id,'runtime')
  metrics.dedup++
  const untilAck=Date.now()+30000
  for(;;){
   assertActive()
   const ack=await call('message',{job_id,op:'receipt',operation_id})
   check(ack.operation_id===operation_id&&ack.message_id===receipt.message_id,'runtime')
   if(ack.delivered&&ack.state==='accepted')break
   check(['queued','claimed'].includes(ack.state)&&Date.now()<untilAck,'runtime')
   await delay(500)
  }
  metrics[lane+'DeliveryMs']??=Date.now()-start
  metrics.accepted++
 }
 async function stop(){
  for(const id of Object.values(jobs))if(a.read(id).pid)a.requestStop(id,'finish')
  await until(()=>Object.values(jobs).every(id=>a.read(id).status==='completed'&&!a.read(id).pid))
 }
 try{
  await a.serveDesk()
  const address=path.join(a.state,'desk.json')
  await until(()=>fs.existsSync(address)&&JSON.parse(fs.readFileSync(address)).pid===process.pid)
  client=await connect()
  mark(trio?'trio':'pair')
  const started=Date.now()
  await Promise.all(lanes.map(dispatch))
  check(new Set(Object.values(jobs)).size===lanes.length,'fixture')
  await waitReplies(1)
  check(metrics[trio?'liveThree':'liveBoth'],'runtime')
  await Promise.all(lanes.map(k=>collect(k,1,files[shared])))
  check(read(shared)===files[shared],'sync')
  metrics.firstMs=Date.now()-started
  mark('integration')
  await integration(a,read,files[shared],trio)
  if(trio)metrics.firstAudit=3
  metrics.firstCases=4
  // Detach only the MCP client. The running terminals must survive.
  await client.close()
  client=await connect()
  metrics.reconnected=1
  mark('contract')
  const next=newContract(),changed=Date.now()
  put(shared,next)
  put('private/notes.txt',rotation)
  await Promise.all(lanes.map(k=>revise(k,next)))
  await waitReplies(2)
  await Promise.all(lanes.map(k=>collect(k,2,next)))
  metrics.sameJob=1
  metrics.revisionMs=Date.now()-changed
  mark('integration')
  check(read(shared)===next,'sync')
  await integration(a,read,next,trio)
  metrics.finalCases=7
  metrics.testPassed=1
  if(trio){
   metrics.finalAudit=6
   mark('conflict')
   await deliver('qa','Use write_file directly to set qa/review.txt to exactly reviewed followed by a newline, no other edits. Reply DONE.')
   await waitReplies(3,['qa'])
   const result=await call('collect',{op:'inspect',job_id:jobs.qa})
   debug('conflict',result.reply,result.conflicts,result.items)
   check(edited&&read(race)===local&&result.reply===3&&!result.partial&&!result.newer_result&&
    result.conflicts===1&&result.items.some(x=>x.file===race&&x.conflict),'sync')
   metrics.conflicts=1
   metrics.conflictReply=result.reply
  }
  await stop()
  mark('undo')
  for(const lane of lanes){
   const id=jobs[lane],others=lanes.filter(k=>k!==lane).map(k=>[file[k],read(file[k])])
   let restored=0
   for(let i=0;i<100;i++){
    const batch=a.recentMerge(id)?.batch
    if(!batch)break
    const result=a.localCollection({op:'undo',job_id:id,batch,operation_id:randomUUID(),confirmed:true,remove_additions:true})
    check(!result.skipped.length&&result.restored.every(f=>f===file[lane]),'sync')
    restored+=result.restored.length
   }
   check(restored>0&&!a.recentMerge(id)?.batch&&read(file[lane])===initial[file[lane]]&&others.every(([name,text])=>read(name)===text),'sync')
   metrics[lane+'Restored']=1
  }
  mark('verify')
  if(trio)check(read(race)===local,'sync')
  check(read(shared)===next&&read('private/notes.txt')===rotation&&read('.env')===secret,'leak')
  metrics.privateSafe=1
  mark('done')
 }finally{
  await client?.close().catch(()=>{})
  for(const id of Object.values(jobs)){
   try{if(a.read(id).pid)a.requestStop(id,'cancel')}catch{}
  }
  globalThis.fetch=send
 }
}

async function main(options){
 let a,reply
 process.on('message',m=>{if(m?.abort)abort=true})
 try{
  check(process.platform==='win32','fixture')
  const root=testTemp('qa-pair-')
  a=await isolated(root,options.fixture)
  await run(a,root,options)
  reply={phase,metrics,passed:true}
 }catch(e){
  if(options.offline)console.error(e)
  const codes=['fixture','sync','edit','test','timeout','leak','runtime','answer']
  reply={phase,metrics,failure:codes.includes(e.message)?e.message:'runtime'}
 }
 if(process.connected)process.send(reply,()=>process.exit(reply.passed?0:1))
 else process.exit(1)
}
if(import.meta.main&&process.send)process.once('message',main)
