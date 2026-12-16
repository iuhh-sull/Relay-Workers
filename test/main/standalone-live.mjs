// Wrapped in a real controlling PTY by test/main/test_standalone.py. Never run on an installed user terminal.
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {setTimeout as delay} from 'node:timers/promises'
import assert from 'node:assert/strict'
import {load,message,eventFrames,syntheticCall} from '../demo/official-cli.mjs'
const cleanup=[]
const {api,work}=await load({after:fn=>cleanup.push(fn)},'standalone',(body,n)=>eventFrames(
 n===1?syntheticCall('read_file',{path:'test.md'}):
 n===3||n===4?syntheticCall('write_file',{path:'receipt.txt',text:'confirmed'}):message('done '+n),body.model))
const id=randomUUID()
const task=api.jobInput.parse({provider:'xingchi',approved_providers:['xingchi'],role:'general',model:'gpt-6.3-astra',
 task:'inspect sample',workspace:'isolated-copy',classification:'approved-copy',tools:['filesystem','shell'],network:'disabled',timeout:50})
api.create(id,task,'xingchi',new Map([['test.md',Buffer.from('sample')]]))
let ended=false
const running=api.attend(id).finally(()=>{ended=true})
const wait=async check=>{
 for(let n=0;n<160;n++){
  const r=api.read(id)
  if(check(r))return r
  if(ended)break
  await delay(60)
 }
 const r=api.read(id)
 throw Error(JSON.stringify([r.status,r.error,r.activity.slice(-3)]))
}
const update=async enabled=>{
 const s=await api.deskAction({action:'local_task_tools',op:'get',job_id:id})
 assert.equal(s.terminal,'standalone')
 await api.deskAction({action:'local_task_tools',op:'set',job_id:id,revision:s.revision,expected_version:s.event,
   policy_version:s.version,operation_id:randomUUID(),choice:{...s.requested,write_file:enabled,run:enabled?'allow':'off'},confirmed:enabled})
}
const enqueue=text=>{
 const op=randomUUID()
 api.enqueue(id,text,op,api.read(id).event)
 const receipt=()=>api.messageReceipt(id,op)
 assert.ok(receipt().queued&&!receipt().delivered)
 return receipt
}
try{
 const first=await wait(r=>r.status==='answered')
 assert.equal(first.result.evidence.at(-1).tool,'read_file')
 await update(false)
 const a=enqueue('TRY_WRITE')
 process.stdout.write('\r\n__QUEUED_1__\r\n')
 const blocked=await wait(r=>r.context.awaitingInput)
 assert.equal(blocked.context.permissionNotice.reason,'disabled')
 assert.ok(a().delivered)
 assert.ok(!fs.existsSync(path.join(work,'receipt.txt')))
 await update(true)
 const b=enqueue('WRITE_APPROVED')
 process.stdout.write('\r\n__QUEUED_2__\r\n')
 const last=await wait(r=>r.reply===2)
 assert.equal(last.id,id)
 assert.equal(last.generation,first.generation)
 assert.equal(fs.readFileSync(path.join(work,'receipt.txt'),'utf8'),'confirmed')
 assert.ok(b().delivered)
 api.requestStop(id,'finish')
 await running
 assert.equal(api.read(id).status,'completed')
 console.log('__PASS__')
}finally{
 if(!ended)api.requestStop(id,'cancel')
 await running
 cleanup.forEach(fn=>fn())
}
