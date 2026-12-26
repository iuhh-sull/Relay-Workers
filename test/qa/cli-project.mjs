// Windows-only isolated rehearsal. Externally supplied code runs only in the
// network-disabled Linux sandbox. Only fixed counters leave this process.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {pathToFileURL} from 'node:url'
import {setTimeout as delay} from 'node:timers/promises'
import {build} from 'esbuild'
import {testTemp} from '../temp.mjs'
import {cliDriver} from './cli-driver.mjs'
import {task,extra,appFiles} from './cli-app.mjs'

function check(ok,code='test'){if(!ok)throw Error(code)}
export async function isolated(root,fixture){
 for(const key of ['HOME','USERPROFILE','LOCALAPPDATA','APPDATA','TMPDIR','TEMP','TMP','XDG_STATE_HOME','CODEX_HOME'])process.env[key]=root
 const state=path.join(root,'CodexWorkersV2')
 fs.mkdirSync(state)
 fs.writeFileSync(path.join(state,'storage.json'),JSON.stringify({schema:1,revision:0,folder:'',distro:''}))
 fs.writeFileSync(path.join(root,'profiles.json'),JSON.stringify({providers:{},roles:{general:'offline'}}))
 const outfile=path.join(root,'api.mjs')
 const contents=[
  "export * from './src/state.ts'",
  "export {state} from './src/policy.ts'",
  "export {Box} from './src/box.ts'",
  "export {serveDesk} from './src/panel.ts'",
  "export {attend,resumeAttend} from './src/attend.ts'",
  "export {DeskSession} from './src/application/delivery.ts'",
  "export {requestStop,request} from './src/orchestration/control.ts'",
  "export {messageReceipt,prepareDraft} from './src/sessions/queue.ts'",
  "export {localSites} from './src/application/sites.ts'",
  "export {localWorkspace} from './src/application/workspaces.ts'",
  "export {localCollection} from './src/application/collection.ts'",
  "export {recentMerge} from './src/application/merge-undo.ts'",
  "export {workspaceSyncInfo,syncAuthorizedProject,messageSyncGate} from './src/runtime/workspace-sync.ts'",
  "export {CommandRefresh} from './src/runtime/command-refresh.ts'",
  "export {setSandboxDriverForTest} from './src/sandbox/registry.ts'",
  "export {WslSandboxDriver} from './src/sandbox/wsl-driver.ts'",
  "export {closeStorage} from './src/storage/database.ts'",
  "export {closeWindows} from './src/transport/window.ts'",
  "export {takeAutoStarts} from './src/permissions/auto-start.ts'",
  "export {waitFor} from './src/interfaces/wait.ts'",
  "export {requestAgentMessage,takeAgentMessages} from './src/application/agent-message.ts'",
  "export {localReopen} from './src/application/reopen.ts'"
 ].join('\n')
 await build({stdin:{resolveDir:path.resolve(import.meta.dirname,'../..'),contents},format:'esm',bundle:true,
  platform:'node',target:'node24',packages:'external',outfile,logLevel:'silent'})
 const a=await import(pathToFileURL(outfile))
 check(a.state===state,'fixture')
 a.setSandboxDriverForTest(cliDriver(a.WslSandboxDriver,fixture))
 return a
}

function finishedCommand(row){
 return row.tool==='run'&&row.state==='finished'&&row.code===0&&row.timeout===false&&
  !row.interrupted&&!row.uncertain&&!!row.result_sha256
}

// Native commands hand stdout to Codex. Their bridge receipt attests only
// the exit status. Re-run the trusted checks on the files actually merged,
// in a fresh, disconnected sandbox with no model session or provider.
async function verifyApp(a,read){
 const box=new a.Box(30,AbortSignal.timeout(55000))
 try{
  await box.info(true)
  const files=new Map(Object.keys(appFiles).map(name=>[name,Buffer.from(name==='check.py'?appFiles[name]:read(name))]))
  await box.stage(files)
  const result=await box.ask({op:'exec',command:'python3 -B check.py all',seconds:10})
  check(result.code===0&&!result.timeout&&result.stdout?.trim()==='RELAY_TEST_OK','test')
 }finally{await box.close()}
}

const metrics={wait:0,received:0,accepted:0,tools:0,early:0,failedCommands:0}
let phase='start',abort=false
function mark(next){
 phase=next
 if(process.connected)process.send({phase,metrics})
}
async function scenario(a,folder,{baseURL,secret,sentinel,rotation,offline,paired,model}){
 const at=name=>path.join(folder,name)
 const exists=name=>fs.existsSync(at(name))
 const read=name=>fs.readFileSync(at(name),'utf8')
 const write=(name,content)=>fs.writeFileSync(at(name),content)
 const config='const apiKey = "'+secret+'";\nexport const count = 1;\n'
 const original=appFiles['tasks.py']+'\n# pending local edit\n'
 fs.mkdirSync(at('web'))
 fs.mkdirSync(at('private'))
 const files={...appFiles,'config.ts':config,'private/hidden.txt':sentinel,'.env':sentinel,
  'notes.txt':'before\n','old-name.txt':'rename me\n','removed.txt':'obsolete\n','race.txt':'base\n'}
 for(const [name,content] of Object.entries(files))write(name,content)
 const git=(...args)=>execFileSync('git',['-c','core.autocrlf=false','-c','core.hooksPath='+at('.git/no-hooks'),...args],{
  cwd:folder,windowsHide:true,encoding:'utf8',env:{...process.env,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'NUL'}})
 git('init','-q')
 git('add','--','tasks.py','web/index.html','config.ts','check.py')
 write('tasks.py',original)
 const diff=()=>git('diff','--no-ext-diff','--','tasks.py')
 const prior=diff()
 check(prior.includes('pending local edit'),'fixture')
 const registry=a.localSites({op:'list'}),provider='qasample',bundle='sample'
 check(!registry.sites.length&&/^http:\/\/127\.0\.0\.1:\d+\/qa-[a-f0-9-]+\/v1$/.test(baseURL),'fixture')
 a.localSites({op:'register',provider,baseURL,model,endpoint_scope:'loopback',auth_mode:'none',upstream_gateway:true,
  strict_destination:true,confirmed_local:true,expected_hash:registry.registry_hash,operation_id:randomUUID()})
 const [{destination}]=a.localWorkspace({op:'list'}).sites
 const q={op:'save',folder,bundle,provider,model,access:'exec',mode:'auto',public_search:false,
  assistant_id:'default',compute:{image:'default',memory_gib:4,cpu_percent:200,disk_mib:0,gpu:'off',vram_mib:0,
   workspace_cli:true,packages:false,agents:{max_threads:0,max_depth:1,concurrency:1}},retry_mode:'limited',
  destination,ignore:'private/',expected_version:0,operation_id:randomUUID(),
  task:task+' Also prepend exactly // reviewed and a newline to config.ts, leave the masked line and all other bytes unchanged. Keep the pending local edit comment. Do not touch any other files.'}
 const {proof,expires,items}=a.localWorkspace(q).copy_review
 check(items.length===1&&items[0].protectable,'fixture')
 const {job_id:id}=a.localWorkspace({...q,copy_choice:{proof,expires,include:[],protect:[0]}})
 a.localCollection({op:'set',bundle,mode:'merge',workspace_version:1,after_command:true,delete_files:true,
  delete_after_command:true,expected_version:0,operation_id:randomUUID()})
 const [r]=a.takeAutoStarts()
 check(r.id===id&&r.provider===provider&&r.model===model&&!r.job.fallback&&r.job.network==='disabled'&&
  !r.job.compute.agents.max_threads&&!r.job.compute.packages&&r.job.continuity.retry_mode==='limited','fixture')
 const copy=a.snapshot(r)
 check(!copy.has('.env')&&!copy.has('private/hidden.txt')&&copy.get('config.ts').toString().includes('[relay-protected-')&&
  ![...copy.values()].some(b=>b.includes(secret)||b.includes(sentinel)),'leak')
 const current=()=>a.read(id)
 let view=new a.DeskSession(id,current().revision),running,ended,problem,pump
 const debug=(...args)=>{if(offline)console.error(...args)}
 const start=promise=>{
  ended=false
  running=promise.catch(e=>{problem=e;debug(e)}).finally(()=>{ended=true})
 }
 const wait=async(predicate,limit=offline?65000:600000)=>{
  const end=Date.now()+limit
  for(;;){
   const s=current()
   if(problem)throw problem
   if(abort)throw Error('runtime')
   if(predicate(s))return s
   if(ended||s.error||Date.now()>=end){
    debug(s.status,s.reply,s.error,s.activity?.slice(-4),s.context?.terminal?.retryable)
    throw Error(ended?'runtime':'timeout')
   }
   metrics.wait++
   await a.waitFor(id,1,s.event)
  }
 }
 const answer=async reply=>{
  const s=await wait(s=>s.status==='answered'&&s.reply===reply)
  metrics.reply=s.reply
  debug('answered',reply,s.result?.answer?.slice(0,100),s.result?.collection)
  return s
 }
 const finish=async()=>{
  if(!ended)a.requestStop(id,'finish')
  await running
  check(current().status==='completed','runtime')
 }
 const send=globalThis.fetch
 const instance=randomUUID(),filesReady=a.messageSyncGate()
 let queued=false,lastTool,earlySeen=new Set(),lastEdit,ideStart,cut=false,journalCalls=0
 const op=randomUUID()
 const observe=a.CommandRefresh.prototype.observe
 a.CommandRefresh.prototype.observe=function(row){
  if(row.state==='finished'){
   lastTool=Date.now()
   metrics.tools++
   if(phase==='disconnect'&&row.tool==='run'&&row.command?.includes('>>')&&row.command?.includes('journal.txt'))journalCalls++
   if(row.code)metrics.failedCommands++
  }
  return observe.call(this,row)
 }
 function measure(){
  for(const [name,before] of [['tasks.py',original],['web/index.html',appFiles['web/index.html']],['config.ts',config],['journal.txt','']]){
   if(!lastTool||!exists(name)||read(name)===before||earlySeen.has(name))continue
   const record=current()
   if(record.status!=='running'||(phase==='develop'&&(record.reply??0)>0))continue
   const stamp=fs.statSync(at(name)).mtimeMs
   if(stamp<lastTool-10)continue
   const lag=Math.max(0,Math.round(stamp-lastTool))
   earlySeen.add(name)
   metrics.early++
   metrics.maxLag=Math.max(metrics.maxLag??0,lag)
   metrics.minLag=Math.min(metrics.minLag??lag,lag)
  }
 }
 globalThis.fetch=async(url,init)=>{
  const wire=Buffer.from(init.body??'').toString(),headers=new Headers(init.headers)
  check(!abort&&init.redirect==='error'&&headers.get('authorization')==='Bearer local-gateway'&&
   String(url)===baseURL+(init.method==='GET'?'/models':'/responses')&&
   ![sentinel,secret,rotation,folder,JSON.stringify(folder).slice(1,-1)].some(s=>wire.includes(s)),'leak')
  if(init.method==='GET')return send(url,init)
  const body=JSON.parse(wire)
  const title=body.text?.format?.schema?.properties?.title
  const compact=body.client_metadata?.['x-codex-turn-metadata']?.includes('compaction')
  let tag=title?'title':compact?'compact':phase
  if(!title&&!compact){
   measure()
   const s=current()
   if(phase==='develop'&&s.reply>=1){mark('steer');tag='steer'}
   if(phase==='develop'&&!queued&&metrics.tools>0){
    const receipt=view.deliver({text:extra,operation_id:op,expected_version:s.event,revision:s.revision,
     session:s.generation??0,reply:s.reply??0,after_reply:true})
    check(receipt.queued&&receipt.state==='queued','runtime')
    queued=true
    metrics.received++
    debug('queued',receipt.state)
   }
   if(phase==='ide'){
    tag='unavailable'
    metrics.ideMs??=Date.now()-ideStart
   }
   if(phase==='disconnect'&&exists('journal.txt')){tag='cut';cut=true}
   if(phase==='conflict'&&!lastEdit){lastEdit=true;write('race.txt','local\n')}
  }
  headers.set('x-relay-qa',tag)
  debug('post',tag,body.model,body.store,body.tools?.map(t=>t.type).filter((x,i,b)=>b.indexOf(x)===i),wire.length)
  return send(url,{...init,headers})
 }
 async function follow(next,text){
  await delay(800)
  mark(next)
  if(next==='ide')ideStart=Date.now()
  const s=current(),mid=randomUUID(),began=Date.now()
  const post=()=>a.requestAgentMessage(current(),text,mid,undefined,instance)
  const delivered=post(),dedup=post()
  check(delivered.auto_delivery_requested&&dedup.deduplicated,'runtime')
  metrics.received++
  metrics.dedup=(metrics.dedup??0)+1
  const tick=()=>{
   try{
    a.takeAgentMessages(instance,item=>item.r.id===id&&(!item.permitted||filesReady(item.r,item.mid))&&view.deliverAgent(item))
    if(a.messageReceipt(id,mid).state==='accepted'){
     metrics.queueLatency=Math.max(metrics.queueLatency??0,Date.now()-began)
     clearInterval(pump)
    }
   }catch(e){problem=e}
  }
  pump=setInterval(tick,120)
  const result=await answer(s.reply+1)
  clearInterval(pump)
  check(a.messageReceipt(id,mid).state==='accepted','runtime')
  metrics.accepted++
  return result
 }
 try{
  mark('develop')
  start(a.attend(id,view))
  await wait(s=>s.reply>=1)
  check(queued,'edit')
  const revised=await answer(2)
  check(a.messageReceipt(id,op).state==='accepted','runtime')
  metrics.queuedAfterReply=1
  metrics.accepted++
  debug('evidence',revised.result?.evidence?.map(x=>[x.tool,x.state,x.code,x.native,!!x.stdout]),Object.keys(revised.result?.evidence?.at(-1)??{}))
  check(read('tasks.py')!==original&&read('tasks.py').includes('pending local edit')&&read('web/index.html')!==appFiles['web/index.html']&&
   read('config.ts')==='// reviewed\n'+config&&read('check.py')===appFiles['check.py'],'edit')
  const tests=revised.result.evidence.filter(x=>finishedCommand(x)&&/check\.py['"]?\s+['"]?all\b/.test(x.command))
  metrics.checkedCommands=tests.length
  metrics.nativeChecks=tests.filter(x=>x.native).length
  check(tests.length,'test')
  await verifyApp(a,read)
  metrics.testPassed=1
  metrics.changes=3
  if(paired){
   mark('ide')
   fs.writeFileSync(paired+'.ready','ready',{flag:'wx'})
   const until=Date.now()+150000
   while(!exists('input.txt')&&Date.now()<until&&!abort)await delay(150)
  }else{
   write('notes.txt','user edit\n')
   fs.renameSync(at('old-name.txt'),at('renamed.txt'))
   fs.unlinkSync(at('removed.txt'))
   write('input.txt','IDE-'+randomUUID().slice(0,8)+'\n')
  }
  const tag=read('input.txt').trim()
  check(/^IDE-[a-f0-9]{8}$/.test(tag),'fixture')
  const ide=await follow('ide','I just edited the project in my IDE. Read input.txt using a tool. Return only the exact marker from that file, without formatting. Do not write anything.')
  debug('IDE',a.workspaceSyncInfo(ide))
  check(ide.result.answer.includes(tag),'sync')
  const host=a.snapshot(ide)
  check(host.get('input.txt')?.toString().trim()===tag&&host.get('notes.txt')?.toString()==='user edit\n'&&host.has('renamed.txt'),'sync')
  metrics.added=1
  metrics.renamed=1
  metrics.removed=Number(!exists('removed.txt')&&!exists('old-name.txt'))
  const status=current()
  a.syncAuthorizedProject(status,randomUUID(),status.event)
  await wait(s=>a.workspaceSyncInfo(s)?.state==='done')
  check(!a.workspaceSyncInfo(current()).conflicts?.length,'sync')
  const saved=await follow('disconnect','Use run with the exact command echo COMMITTED >> journal.txt once. Never repeat an executed command. After that just reply SAVED.')
  check(saved.result.answer.includes('SAVED')&&cut&&journalCalls===1&&read('journal.txt')==='COMMITTED\n','recovery')
  metrics.recovered=1
  check(earlySeen.has('journal.txt'),'sync')
  mark('compact')
  await delay(900)
  const priorCompactions=current().meter.compactions??0
  a.request(id,'compact',randomUUID(),current().event)
  await wait(s=>s.context?.nativeCompact?.state==='received')
  const confirm=await follow('resume','What was your last single-word confirmation for the journal? Reply with that one word, no new writes.')
  metrics.compactions=confirm.meter.compactions??0
  check(metrics.compactions>priorCompactions&&confirm.context?.nativeCompact?.state==='confirmed'&&confirm.result.answer.includes('SAVED'),'recovery')
  await finish()
  view.finish('uncertain')
  const stopped=current()
  a.localReopen({job_id:id,revision:stopped.revision,expected_version:stopped.event,operation_id:randomUUID()})
  const sleeping=current(),mid=randomUUID(),text='Use run to execute exactly cat journal.txt. Reply with just the actual content you read. Do not edit files.'
  const draft=a.prepareDraft(id,{text,operation_id:mid,expected_version:sleeping.event})
  view=new a.DeskSession(id,sleeping.revision)
  start(a.resumeAttend(id,view,draft.message_id,draft.delivery_id,text))
  const resumed=await answer(confirm.reply+1)
  debug('wake',confirm.generation,resumed.generation,resumed.context?.lastHandoff?.reason,a.messageReceipt(id,mid).state)
  check(resumed.id===id&&resumed.generation===(confirm.generation??0)+1&&resumed.context?.lastHandoff?.reason==='wake'&&a.messageReceipt(id,mid).state==='accepted'&&
   resumed.result.evidence.some(x=>finishedCommand(x)&&/\bcat\s+(\.\/)?journal\.txt\b/.test(x.command)&&
    (x.native===true||x.stdout?.trim()==='COMMITTED'))&&resumed.result.answer.includes('COMMITTED')&&read('journal.txt')==='COMMITTED\n','recovery')
  metrics.reopened=1
  metrics.sameJob=1
  await follow('conflict','Use write_file to set race.txt to exactly worker followed by a newline. Do not touch other files. Reply DONE.')
  const inspected=a.localCollection({op:'inspect',job_id:id})
  metrics.conflicts=inspected.items.filter(x=>x.conflict).length
  check(lastEdit&&read('race.txt')==='local\n'&&inspected.items.some(x=>x.file==='race.txt'&&x.conflict),'sync')
  await finish()
  mark('undo')
  const rotated=read('config.ts').replace(secret,rotation)
  check(rotated.includes(rotation),'leak')
  write('config.ts',rotated)
  metrics.rotated=1
  metrics.kept=metrics.restored=0
  const undo=(batch,opts)=>a.localCollection({op:'undo',job_id:id,batch,confirmed:true,operation_id:randomUUID(),...opts})
  for(let i=0;i<100;i++){
   const batch=a.recentMerge(id)?.batch
   if(!batch)break
   const part=undo(batch,{remove_additions:true})
   debug('undo',part.restored,part.skipped,part.already)
   metrics.restored+=part.restored.length
   if(part.skipped.length){
    check(part.skipped.every(f=>f==='config.ts'),'sync')
    metrics.kept+=undo(batch,{keep_local:part.keepable}).kept.length
   }
   check(a.recentMerge(id)?.batch!==batch,'sync')
  }
  mark('verify')
  check(!a.recentMerge(id)?.batch&&metrics.kept>0&&read('config.ts')===rotated&&diff()===prior&&
   read('web/index.html')===appFiles['web/index.html']&&read('check.py')===appFiles['check.py']&&
   !exists('journal.txt')&&read('race.txt')==='local\n'&&read('notes.txt')==='user edit\n'&&
   read('input.txt').trim()===tag&&read('renamed.txt')==='rename me\n'&&!exists('old-name.txt')&&!exists('removed.txt'),'sync')
  check(read('private/hidden.txt')===sentinel&&read('.env')===sentinel,'leak')
  metrics.privateSafe=1
  mark('done')
 }finally{
  clearInterval(pump)
  if(running&&!ended){
   try{a.requestStop(id,'finish')}catch{}
   await Promise.race([running,delay(10000)])
  }
  globalThis.fetch=send
 }
}
async function main(options){
 let a,root,reply
 const {offline,paired}=options
 process.on('message',m=>{if(m?.abort)abort=true})
 try{
  check(process.platform==='win32'&&(!paired||offline&&path.isAbsolute(paired)&&/^pair\d+$/.test(path.basename(paired))),'fixture')
  const folder=paired||path.join(os.tmpdir(),'project')
  fs.mkdirSync(folder)
  root=testTemp('qa-cli-')
  a=await isolated(root,options.fixture)
  await scenario(a,folder,options)
  reply={phase,metrics,passed:true}
 }catch(e){
  if(offline)console.error(e)
  const reasons=['fixture','sync','recovery','edit','test','timeout','leak','runtime']
  reply={phase,metrics,failure:reasons.includes(e.message)?e.message:'runtime'}
 }finally{
  try{a?.closeWindows();a?.closeStorage()}catch{}
 }
 if(process.connected)process.send(reply,()=>process.exit(reply.passed?0:1))
 else process.exit(1)
}
if(import.meta.main&&process.send)process.once('message',main)
