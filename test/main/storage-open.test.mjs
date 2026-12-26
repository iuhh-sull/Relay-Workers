import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs'
import {pathToFileURL} from 'node:url'
import {DatabaseSync} from 'node:sqlite'
import {execFileSync} from 'node:child_process'
import {build} from 'esbuild'
import {testTemp} from '../temp.mjs'

// Pause inside localKey without using a key file, PowerShell or a wall clock.
async function setup(t){
 const tmp=testTemp('storage-open-'),outfile=path.join(tmp,'open.mjs')
 t.after(()=>fs.rmSync(tmp,{recursive:true,force:true,maxRetries:5,retryDelay:100}))
 const key=path.join(tmp,'probe.mjs')
 fs.writeFileSync(key,`
  export {Vault} from ${JSON.stringify(path.resolve('src/storage/crypto.ts'))}
  export const probe={fingerprint:'synthetic',onKey(){}}
  export const keyFingerprint=()=>probe.fingerprint
  export function localKey(root,allowCreate){
   probe.onKey(root,allowCreate)
   return Buffer.alloc(32,7)
  }
 `)
 await build({
  stdin:{resolveDir:process.cwd(),contents:`
   export {store,openStore,closeStorage,transaction} from './src/storage/database.ts'
   export {state,dataRoot} from './src/config/paths.ts'
   export {probe} from './crypto.js'
   export const url=import.meta.url
  `},
  define:{'process.env.LOCALAPPDATA':JSON.stringify(tmp)},
  bundle:true,platform:'node',format:'esm',packages:'external',outfile,
  plugins:[{name:'synthetic-key',setup(b){
   b.onResolve({filter:/^\.\/crypto\.js$/},()=>({path:key}))
  }}]
 })
 const api=await import(pathToFileURL(outfile))
 assert.equal(path.dirname(api.state),tmp)
 assert.equal(api.dataRoot,api.state)
 return api
}

function observeLocks(api){
 const observations=[]
 api.probe.onKey=(root,create)=>{
  assert.equal(root,api.state)
  const other=new DatabaseSync(path.join(root,'relay.sqlite'))
  try{
   other.exec('PRAGMA busy_timeout=0')
   try{other.exec('BEGIN IMMEDIATE')}
   catch(error){
    if(error.errcode!==5)throw error
    observations.push({create,locked:true})
    return
   }
   other.exec('ROLLBACK')
   observations.push({create,locked:false})
  }finally{other.close()}
 }
 return observations
}

test('首次建库在写锁内创建密钥，重开已有库时解封不占用 SQLite 写锁',async t=>{
 const api=await setup(t)
 const observations=observeLocks(api)
 for(const create of [true,false]){
  try{api.store()}finally{api.closeStorage()}
  assert.deepEqual(observations.splice(0),[{create,locked:create}])
 }
})

test('解封期间指纹变更会拒绝开库，恢复后可重新打开并取得写锁',async t=>{
 const api=await setup(t)
 try{
  api.store()
  api.closeStorage()
  const original=api.probe.fingerprint
  api.probe.onKey=()=>{api.probe.fingerprint='changed'}
  assert.throws(()=>api.store(),/数据密钥已更换/)
  assert.equal(api.openStore(),undefined)
  api.probe.fingerprint=original
  api.probe.onKey=()=>{}
  const reopened=api.store()
  assert.equal(api.openStore(),reopened)
  assert.equal(api.transaction(s=>s),reopened)
 }finally{api.closeStorage()}
})

for(const version of [3,0])test('解封时数据库版本变为 '+version+'，拒绝开库且不重新创建密钥',async t=>{
 const api=await setup(t)
 try{
  api.store()
  api.closeStorage()
  const calls=[]
  api.probe.onKey=(root,create)=>{
   calls.push(create)
   const other=new DatabaseSync(path.join(root,'relay.sqlite'))
   try{other.exec('PRAGMA user_version='+version)}finally{other.close()}
  }
  assert.throws(()=>api.store(),/数据库版本不兼容/)
  assert.deepEqual(calls,[false])
  assert.equal(api.openStore(),undefined)
 }finally{api.closeStorage()}
})

test('首次争用时其他进程先完成建库，后来者在写锁外解封已有密钥',async t=>{
 const api=await setup(t)
 const observations=observeLocks(api)
 const exec=DatabaseSync.prototype.exec
 // Force a real competing opener between the initial version read and the first lock.
 t.mock.method(DatabaseSync.prototype,'exec',function(sql){
  if(sql.includes('BEGIN IMMEDIATE')){
   DatabaseSync.prototype.exec.mock.restore()
   const child='import * as a from '+JSON.stringify(api.url)+';a.store();a.closeStorage()'
   execFileSync(process.execPath,['--input-type=module','-e',child],{
    cwd:path.dirname(api.state),env:{LOCALAPPDATA:path.dirname(api.state)},timeout:10000
   })
  }
  return exec.call(this,sql)
 })
 try{api.store()}finally{api.closeStorage()}
 assert.deepEqual(observations,[{create:false,locked:false}])
})
