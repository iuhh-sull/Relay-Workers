import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {build} from 'esbuild'
import {sandbox} from '../demo/helpers.mjs'
const mod=await build({stdin:{resolveDir:process.cwd(),contents:`
 export {firstStorage} from './src/config/first-storage.ts'
 export {checkedFolder,readLocation,initial,markerFile,movedFile} from './src/config/location.ts'
`},bundle:true,write:false,platform:'node',format:'esm'})
const {firstStorage,checkedFolder,readLocation,initial,markerFile,movedFile}=await import('data:text/javascript;base64,'+
 Buffer.from(mod.outputFiles[0].contents).toString('base64'))
const prepare=folder=>{fs.mkdirSync(folder,{recursive:true});return true}
const fixture=t=>{
 const {root}=sandbox(t)
 const control=path.join(root,'control'),folder=path.join(root,'D','CodexWorkersV2')
 fs.mkdirSync(path.join(control,'inbox'),{recursive:true})
 fs.mkdirSync(path.join(control,'jobs'))
 return {control,folder}
}
test('新安装优先初始化 D 盘候选目录，保留指针和目录标记，不创建本地任务库', t=>{
 const {control,folder}=fixture(t)
 const chosen=firstStorage(control,folder,prepare)
 assert.equal(chosen.folder,folder)
 assert.deepEqual(readLocation(control),chosen)
 assert.equal(checkedFolder(control,chosen),folder)
 assert.ok(fs.existsSync(path.join(control,movedFile)))
 assert.equal(fs.readFileSync(path.join(folder,markerFile),'utf8'),chosen.marker)
 assert.equal(fs.existsSync(path.join(control,'relay.sqlite')),false)
 const db=new DatabaseSync(path.join(folder,'relay.sqlite'),{readOnly:true})
 try{assert.equal(db.prepare('PRAGMA user_version').get().user_version,0)}finally{db.close()}
 assert.deepEqual(firstStorage(control,folder,()=>assert.fail('不可重复选择')),chosen)
 fs.renameSync(folder,folder+'-detached')
 assert.throws(()=>checkedFolder(control,readLocation(control)),/未切回默认盘/)
 assert.equal(fs.existsSync(path.join(control,'relay.sqlite')),false)
})
test('已有任务、非空收件目录、已保存位置或损坏指针均不初始化新盘',t=>{
 for(const name of ['relay.sqlite','state.key','connection-monitor.sqlite','gateway-v2.sqlite','inbox/public.txt','jobs/item.txt','reviewed/old.json']){
  const {control,folder}=fixture(t)
  const old=path.join(control,name)
  fs.mkdirSync(path.dirname(old),{recursive:true})
  fs.writeFileSync(old,'prior')
  assert.equal(firstStorage(control,folder,()=>assert.fail('不应探测其他盘')),initial)
  assert.equal(fs.readFileSync(old,'utf8'),'prior')
  assert.equal(fs.existsSync(folder),false)
 }
 const {control,folder}=fixture(t)
 const saved={...initial,distro:'Ubuntu',revision:2}
 fs.writeFileSync(path.join(control,'storage.json'),JSON.stringify(saved))
 assert.deepEqual(firstStorage(control,folder,()=>assert.fail('不应覆盖已保存位置')),saved)
 fs.writeFileSync(path.join(control,'storage.json'),'{')
 assert.throws(()=>firstStorage(control,folder,prepare),/storage.json/)
 assert.equal(fs.existsSync(folder),false)
})
test('D 盘不可用、已占用或经过链接时保留原位置并给出提示，不自动迁移或覆盖',t=>{
 for(const problem of ['unavailable','occupied','denied',...(process.platform==='win32'?[]:['linked'])]){
  const {control,folder}=fixture(t)
  if(problem==='occupied'){prepare(folder);fs.writeFileSync(path.join(folder,'prior'),'keep')}
  if(problem==='linked'){
   fs.mkdirSync(path.dirname(folder))
   fs.symlinkSync(control,folder)
  }
  const chosen=firstStorage(control,folder,()=>{
   if(problem==='denied')throw Error('read-only')
   return problem!=='unavailable'
  })
  assert.equal(checkedFolder(control,chosen),control)
  assert.equal(chosen.fallback,problem==='occupied'?'occupied':'unavailable')
  assert.deepEqual(firstStorage(control,folder,()=>assert.fail('不得自动切换')),chosen)
  if(problem==='occupied')assert.equal(fs.readFileSync(path.join(folder,'prior'),'utf8'),'keep')
  assert.equal(fs.existsSync(path.join(control,movedFile)),false)
 }
})
