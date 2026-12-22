import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {spawn} from 'node:child_process'
import {randomBytes,randomUUID} from 'node:crypto'
import {createInterface} from 'node:readline'
import {pathToFileURL} from 'node:url'
import {build} from 'esbuild'

test('工作区容量、快照分块认证与 Python 桥接，未改动的大素材不占变更额度',{timeout:60000},async t=>{
 const tmp=fs.mkdtempSync(path.join(import.meta.dirname,'project-capacity-'))
 t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}))
 const folder=path.join(tmp,'studio'),box=path.join(tmp,'box'),outfile=path.join(tmp,'code','entry.mjs')
 for(const name of [folder,box])fs.mkdirSync(name)
 await build({stdin:{contents:[
  "export {readProjectSource} from './src/permissions/project-source.ts'",
  "export {writeSnapshot,readSnapshot} from './src/permissions/input-snapshot.ts'",
  "export {Box} from './src/box.ts'",
  "export {Vault} from './src/storage/crypto.ts'",
  "export {diskSize,blockBytes} from './src/permissions/file-content.ts'",
  "export {largeCapacity,maxCapacity} from './shared/project-capacity.ts'"
 ].join('\n'),resolveDir:process.cwd()},outfile,platform:'node',format:'esm',target:'node24',bundle:true,packages:'external',
 define:{RELAY_REHEARSAL:'false','process.env.LOCALAPPDATA':JSON.stringify(path.join(tmp,'control'))}})
 const api=await import(pathToFileURL(outfile))
 const file=path.join(folder,'scene.blend'),bytes=68*1024**2+31
 fs.writeFileSync(file,Buffer.from('BLENDER\0test-snapshot-data'))
 fs.truncateSync(file,bytes)
 // Each incidental email-like fragment straddles a different block boundary.
 const fragments=Buffer.from('H@s8.xM\0k@M9.vQ')
 const offsets=[api.blockBytes-2,2*api.blockBytes-10]
 const scene=fs.openSync(file,'r+')
 try{
  for(const pos of offsets)assert.equal(fs.writeSync(scene,fragments,0,fragments.length,pos),fragments.length)
 }finally{fs.closeSync(scene)}
 fs.writeFileSync(path.join(folder,'scene.py'),'print(1)')
 const skills=new Map()
 for(let i=1;i<=37;i++){
  const name='demo-'+i,relative='.agents/skills/'+name+'/SKILL.md'
  const data=Buffer.from('---\nname: '+name+'\ndescription: Demo '+i+'\n---\n示例 '+i+'\n')
  fs.mkdirSync(path.dirname(path.join(folder,relative)),{recursive:true})
  fs.writeFileSync(path.join(folder,relative),data)
  skills.set(relative,data)
 }
 for(let i=0;i<501-skills.size;i++)fs.writeFileSync(path.join(folder,'tiny-'+i+'.md'),'ok')
 const small=api.readProjectSource(folder,{include_skills:true})
 assert.equal(small.files.size,500)
 assert.equal(small.skipped.oversize,1)
 const first=api.readProjectSource(folder,{capacity:api.largeCapacity,include_skills:true})
 assert.equal(first.files.size,503)
 assert.deepEqual([...first.files.keys()].filter(f=>f.endsWith('/SKILL.md')).sort(),[...skills.keys()].sort())
 const id=randomUUID(),vault=new api.Vault(randomBytes(32)),target=path.join(tmp,'snapshot.json')
 const staged=api.writeSnapshot(target,id,first.files,vault)
 assert.ok(fs.statSync(target).size<bytes+1024**2)
 fs.writeFileSync(file,'changed after submission')
 assert.throws(()=>api.writeSnapshot(path.join(tmp,'stale'),id,first.files,vault),/已变化/)
 const restored=api.readSnapshot(target,id,staged,vault)
 assert.equal(restored.get('scene.blend').length,bytes)
 for(const [name,data] of skills)assert.deepEqual(restored.get(name),data,name)
 assert.throws(()=>api.readSnapshot(target,randomUUID(),staged,vault),/认证/)
 if(process.platform==='win32'){t.diagnostic('POSIX dir_fd bridge verified under WSL');return}
 const bridge=spawn('python3',['-I','-B','-c',[
   'import pathlib, runpy, sys',
   'm = runpy.run_path(sys.argv[1])',
   'm["dispatch"].__globals__["root"] = pathlib.Path(sys.argv[2])',
   'm["main"]()'
  ].join('\n'),path.resolve('release/runtime/sandbox/bridge.py'),box],{stdio:['pipe','pipe','inherit']})
 t.after(()=>bridge.kill())
 const lines=createInterface({input:bridge.stdout})[Symbol.asyncIterator]()
 const task=Object.create(api.Box.prototype)
 task.ask=async q=>{
  bridge.stdin.write(JSON.stringify(q)+'\n')
  const {value}=await lines.next()
  const answer=JSON.parse(value)
  assert.ok(!answer.error,q.op+' '+answer.error)
  return answer
 }
 await task.stage(restored)
 assert.equal(fs.statSync(path.join(box,'scene.blend')).size,bytes)
 const stagedScene=fs.openSync(path.join(box,'scene.blend'),'r')
 try{
  for(const pos of offsets){
   const actual=Buffer.alloc(fragments.length)
   assert.equal(fs.readSync(stagedScene,actual,0,actual.length,pos),actual.length)
   assert.deepEqual(actual,fragments)
  }
 }finally{fs.closeSync(stagedScene)}
 for(const [name,data] of skills)assert.deepEqual(fs.readFileSync(path.join(box,name)),data,name)
 fs.writeFileSync(path.join(box,'scene.py'),'print(2)')
 const after=await task.collect()
 assert.equal(after.size,503)
 assert.equal(after.excluded,undefined)
 assert.equal(after.get('scene.blend'),restored.get('scene.blend'))
 for(const [name,data] of skills)assert.deepEqual(after.get(name),data,name)
 assert.equal(after.get('scene.py').toString(),'print(2)')
 assert.equal(fs.readFileSync(path.join(folder,'scene.py'),'utf8'),'print(1)')
 const fd=fs.openSync(target,'r+')
 const end=fs.statSync(target).size-1
 const last=Buffer.alloc(1)
 fs.readSync(fd,last,0,1,end)
 last[0]^=1
 fs.writeSync(fd,last,0,1,end)
 fs.closeSync(fd)
 assert.throws(()=>{for(const part of restored.get('scene.blend').chunks())assert.ok(part.length<=2*1024**2)},/认证/)
 bridge.stdin.end()
})
