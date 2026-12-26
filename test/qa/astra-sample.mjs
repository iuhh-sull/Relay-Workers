// One-shot subprocess only. No provider credential, shell, source path or custom prompt as input.
import {randomInt,randomUUID} from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {pathToFileURL} from 'node:url'
import {build} from 'esbuild'
import {testTemp} from '../temp.mjs'

const provider='qasample',file='config.ts'
const prompt='Read config.ts once using read_file. Then use write_file once to replace its full text. Prepend exactly "// reviewed" and a line feed, and increase the exported count by one. Use LF line endings. Preserve the full placeholder line, every other character and the final LF. After successful write, return the new integer as digits only, with no punctuation.'
class SampleMismatch extends Error {}
let started=false
function check(ok){if(!ok)throw Error('QA check failed')}

async function isolatedApi(root){
 for(const key of ['HOME','USERPROFILE','LOCALAPPDATA','APPDATA','TMPDIR','TEMP','TMP','XDG_STATE_HOME','CODEX_HOME'])process.env[key]=root
 const state=path.join(root,'CodexWorkersV2')
 fs.mkdirSync(state)
 fs.writeFileSync(path.join(state,'storage.json'),JSON.stringify({schema:1,revision:0,folder:'',distro:''}))
 fs.writeFileSync(path.join(root,'profiles.json'),JSON.stringify({providers:{},roles:{general:'offline'}}))
 const outfile=path.join(root,'api.mjs')
 const contents=[
  "export {state,save} from './src/task-policy.ts'",
  "export {snapshot,persist,read} from './src/state.ts'",
  "export {closeStorage} from './src/storage/database.ts'",
  "export {closeWindows} from './src/transport/window.ts'",
  "export {shared} from './src/transport/circuit.ts'",
  "export {connect,catalog} from './src/gateway.ts'",
  "export {interactiveRelay} from './src/relay.ts'",
  "export {localWorkspace} from './src/application/workspaces.ts'",
  "export {localSites} from './src/application/sites.ts'",
  "export {finishCollection,localCollection,collectAfterCommand} from './src/application/collection.ts'",
  "export {takeAutoStarts} from './src/permissions/auto-start.ts'",
  "export {recentMerge} from './src/application/merge-undo.ts'"
 ].join('\n')
 await build({stdin:{resolveDir:path.resolve(import.meta.dirname,'../..'),contents},format:'esm',bundle:true,
  platform:'node',target:'node24',packages:'external',outfile,logLevel:'silent'})
 const a=await import(pathToFileURL(outfile))
 check(a.state===state)
 return a
}

function tool(name){
 const properties={path:{type:'string',enum:[file]}}
 if(name==='write_file')properties.text={type:'string',description:'Complete replacement text'}
 return {type:'function',name,strict:true,parameters:{type:'object',properties,required:Object.keys(properties),additionalProperties:false}}
}

async function project(a,folder,baseURL,model,signal){
 const count=randomInt(21,98),secret='demo-'+randomUUID().slice(0,16),sentinel='sentinel-'+randomUUID()
 const original='const apiKey = "'+secret+'";\nexport const count = '+count+';\n'
 const edited=s=>'// reviewed\n'+s.replace('count = '+count,'count = '+(count+1))
 const target=path.join(folder,file),excluded=path.join(folder,'private','hidden.txt')
 fs.mkdirSync(path.dirname(excluded))
 fs.writeFileSync(excluded,sentinel)
 fs.writeFileSync(target,original)
 const empty=a.localSites({op:'list'})
 check(!empty.sites.length)
 a.localSites({op:'register',provider,baseURL,model,endpoint_scope:'loopback',auth_mode:'none',upstream_gateway:true,
  strict_destination:true,confirmed_local:true,expected_hash:empty.registry_hash,operation_id:randomUUID()})
 const {sites}=a.localSites({op:'list'})
 check(sites.length===1&&sites[0].baseURL===baseURL&&sites[0].auth_mode==='none')
 const [{destination}]=a.localWorkspace({op:'list'}).sites
 const q={op:'save',folder,bundle:'sample',provider,model,access:'write',mode:'auto',public_search:false,
  assistant_id:'default',compute:{workspace_cli:false,packages:false,agents:{max_threads:0}},retry_mode:'off',
  destination,ignore:'private/',writeback:{when:'command'},expected_version:0,operation_id:randomUUID(),task:prompt}
 const {proof,expires,items}=a.localWorkspace(q).copy_review
 check(items.length===1&&items[0].protectable)
 const saved=a.localWorkspace({...q,copy_choice:{proof,expires,include:[],protect:[0]}})
 const [r]=a.takeAutoStarts()
 check(r.id===saved.job_id&&r.provider===provider&&r.model===model&&!r.job.fallback&&r.job.network==='disabled')
 check(r.job.file_access==='write'&&!r.job.tools.includes('shell')&&r.job.compute.agents.max_threads===0&&r.job.continuity.retry_mode==='off')
 const before=a.snapshot(r),view=before.get(file).toString()
 check(before.size===1&&!view.includes(secret)&&view.includes('[relay-protected-'))
 r.pid=process.pid;r.status='running';r.context.toolRuntime={terminal:'desk',workspaceSync:2}
 a.persist(r)

 let requests=0
 const send=globalThis.fetch
 globalThis.fetch=async(url,init)=>{
  signal.throwIfAborted()
  const first=++requests===1
  check(requests<=5&&String(url)===baseURL+(first?'/models':'/responses')&&init.method===(first?'GET':'POST'))
  check(init.redirect==='error'&&new Headers(init.headers).get('authorization')==='Bearer local-gateway')
  const wire=Buffer.from(init.body??'').toString()
  check(Buffer.byteLength(wire)<=16384&&![secret,sentinel,'private/',folder,JSON.stringify(folder).slice(1,-1)].some(s=>wire.includes(s)))
  return send(url,init)
 }
 signal.throwIfAborted()
 const client=await a.connect(provider)
 const rows=await a.catalog(client,signal,undefined,undefined,undefined,{retry_mode:'off'})
 check(rows.length===1&&rows[0].id===model)
 const input=[{role:'user',content:prompt}]
 async function ask(name){
  let output
  const relay=a.interactiveRelay(r,client,signal,{committed:(_,items)=>{output=items}})
  const body={input,model,store:false,stream:true,tools:name?[tool(name)]:[]}
  if(name)body.tool_choice={type:'function',name}
  const response=await relay({headers:{},body:Buffer.from(JSON.stringify(body)).toString('base64')})
  signal.throwIfAborted()
  // Drop assistant prose from tool turns. Only validated calls enter the
  // next request. Refusals, extra calls and unknown output kinds still fail.
  const visible=output.filter(x=>{
   if(x.type==='reasoning')return false
   if(x.type!=='message')return true
   check(x.role==='assistant'&&Array.isArray(x.content)&&x.content.length>0&&
    x.content.every(p=>p.type==='output_text'&&typeof p.text==='string'&&p.refusal==null))
   return !name
  })
  check(response.code===200&&visible.length===1)
  const item=visible[0]
  if(!name){check(item.type==='message'&&item.role==='assistant');return r.summary.trim()}
  check(item.type==='function_call'&&item.name===name&&item.namespace==null&&/^[A-Za-z0-9_-]{1,128}$/.test(item.call_id))
  const args=JSON.parse(item.arguments)
  check(args.path===file&&Object.keys(args).sort().join(',')===(name==='read_file'?'path':'path,text'))
  input.push({type:'function_call',name,arguments:JSON.stringify(args),call_id:item.call_id})
  return {args,reply:output=>input.push({type:'function_call_output',call_id:item.call_id,output})}
 }

 const read=await ask('read_file')
 read.reply(view)
 const write=await ask('write_file')
 if(write.args.text!==edited(view))throw new SampleMismatch('edit')
 // Only the validated model output is passed to collection. Never interpret it as code.
 const after=new Map(before)
 after.set(file,Buffer.from(write.args.text))
 const result=await a.collectAfterCommand(r,before,async()=>after,()=>!signal.aborted)
 check(result.merged===1&&fs.readFileSync(target,'utf8')===edited(original))
 write.reply(JSON.stringify({written:true}))
 async function finish(reply,expected){
  const answer=await ask()
  if(answer!==String(expected))throw new SampleMismatch('answer')
  r.reply=reply
  r.result={...a.save(r.id,before,after,r.job,[],reply),answer}
  r.status='answered'
  a.finishCollection(r,before)
  delete r.pid
  a.persist(r)
  check(r.result.collection.complete&&a.read(r.id).reply===reply)
  return answer
 }
 const answer=await finish(1,count+1)
 input.push({role:'assistant',content:answer},{role:'user',content:'What was count before the edit? Return the original integer as digits only, with no punctuation.'})
 await finish(2,count)
 check(requests===5)
 a.localCollection({op:'undo',job_id:r.id,batch:a.recentMerge(r.id).batch,confirmed:true,operation_id:randomUUID()})
 check(fs.readFileSync(target,'utf8')===original&&fs.readFileSync(excluded,'utf8')===sentinel)
}

export async function runSample(options={}){
 let passed=false,root,folder,a,reason
 const send=globalThis.fetch
 try{
  const {baseURL,model,signal=AbortSignal.timeout(180000)}=options
  const route=typeof baseURL==='string'&&/^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/qa-[a-f0-9]{32}\/v1$/.exec(baseURL)
  check(route&&Number(route[1])<=65535&&typeof model==='string'&&model.length<=64&&/^(?:gpt-)?6\.3(?:-[a-z0-9.-]+)?$/i.test(model))
  check(process.connected&&!started&&signal instanceof AbortSignal&&Object.keys(options).every(k=>['baseURL','model','signal'].includes(k)))
  signal.throwIfAborted()
  started=true
  root=testTemp('astra-')
  folder=fs.mkdtempSync(path.join(path.dirname(root),'relay-synthetic-'))
  a=await isolatedApi(root)
  await project(a,folder,baseURL,model,signal)
  passed=!signal.aborted
 }catch(error){
  if(error instanceof SampleMismatch)reason=error.message
 }finally{
  globalThis.fetch=send
  try{a?.closeWindows();a?.shared.close();a?.closeStorage()}catch{passed=false}
  for(const dir of [folder,root])if(dir)try{fs.rmSync(dir,{recursive:true,force:true,maxRetries:5})}catch{passed=false}
 }
 return {passed,...(reason&&{reason})}
}
