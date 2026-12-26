import {test} from 'node:test'
import assert from 'node:assert/strict'
import {fork} from 'node:child_process'
import {once} from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import {build} from 'esbuild'
import {testTemp} from '../temp.mjs'

// A fresh process per open exercises Windows PowerShell and the real
// current-user envelope. Only synthetic rows live under this temporary root.
test('Windows DPAPI：四进程同时首启，四个新进程重开并读取彼此写入的加密记录',
 {skip:process.platform!=='win32',timeout:60000},async t=>{
 const tmp=testTemp('storage-dpapi-'),outfile=path.join(tmp,'opener.mjs')
 t.after(()=>fs.rmSync(tmp,{recursive:true,force:true,maxRetries:5,retryDelay:100}))
 await build({
  stdin:{resolveDir:process.cwd(),contents:`
   import assert from 'node:assert/strict'
   import path from 'node:path'
   import {state,dataRoot} from './src/config/paths.ts'
   import {transaction,closeStorage} from './src/storage/database.ts'
   assert.equal(path.dirname(state),process.cwd())
   assert.equal(dataRoot,state)
   process.once('message',({phase,index})=>{
    try{
     transaction(({db,vault})=>{
      if(phase==='reopen'){
       const rows=db.prepare("SELECT key,value FROM meta WHERE key GLOB 'cold-*'").all()
       assert.equal(rows.length,4)
       for(const {key,value} of rows)assert.equal(vault.open(key,value),key)
      }
      const label=phase+'-'+index
      db.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run(label,vault.seal(label,label))
     })
    }finally{closeStorage();process.disconnect()}
   })
   process.send('ready')
  `},
  format:'esm',bundle:true,platform:'node',target:'node24',packages:'external',outfile
 })
 const env={SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR,LOCALAPPDATA:tmp,USERPROFILE:tmp,
  HOME:tmp,APPDATA:tmp,TEMP:tmp,TMP:tmp}
 for(const phase of ['cold','reopen']){
  const children=Array.from({length:4},()=>fork(outfile,[],{cwd:tmp,env,windowsHide:true,execArgv:[]}))
  const completed=children.map(child=>once(child,'close'))
  try{
   await Promise.all(children.map(async(child,i)=>{
    const [ready]=await Promise.race([once(child,'message'),completed[i]])
    assert.equal(ready,'ready')
   }))
   const start=Date.now()
   children.forEach((child,index)=>child.send({phase,index}))
   const exits=await Promise.all(completed)
   t.diagnostic(phase+' DPAPI processes=4 elapsed_ms='+(Date.now()-start)+' exit_codes='+exits.map(([code])=>code).join(','))
   for(const [code,signal] of exits)assert.deepEqual([code,signal],[0,null])
  }finally{
   for(const child of children)if(child.exitCode===null&&child.signalCode===null)child.kill()
   await Promise.allSettled(completed)
  }
 }
})
