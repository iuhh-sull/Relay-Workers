import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {randomBytes,randomUUID} from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {createInterface} from 'node:readline'
import {after,test} from 'node:test'
import {pathToFileURL} from 'node:url'
import {build} from 'esbuild'

const temp=fs.mkdtempSync(path.join(import.meta.dirname,'.skill-paths-'))
after(()=>fs.rmSync(temp,{recursive:true,force:true}))
const outfile=path.join(temp,'app','reader.mjs')
await build({stdin:{contents:[
 "export {blockedCopyPath} from './shared/copy-path.ts'",
 "export {pickedFiles,droppedFiles} from './frontend/components/copy-sources.ts'",
 "export {readBundle} from './src/permissions/bundle.ts'",
 "export {readProjectSource} from './src/permissions/project-source.ts'",
 "export {readSnapshot,writeSnapshot} from './src/permissions/input-snapshot.ts'",
 "export {Vault} from './src/storage/crypto.ts'",
 "export {Box} from './src/box.ts'"
].join('\n'),resolveDir:process.cwd()},outfile,platform:'node',format:'esm',target:'node24',bundle:true,packages:'external',
 define:{RELAY_REHEARSAL:'false','process.env.LOCALAPPDATA':JSON.stringify(path.join(temp,'control'))}})
const api=await import(pathToFileURL(outfile))
const skill='.agents/skills/demo/SKILL.md'
const allowed=[skill,'src/'+skill,'.agents/skills/demo/scripts/test.py','src/server/auth/index.ts','ui/settings.css']
const denied=['.agents','.agents/skills','.agents/skills/SKILL.md','.agents/private.json','.agents/other/'+skill,
 '.agents/skills/demo/.other/file','.agents/skills/demo/.env','.agents/skills/demo/auth.json','.agents/skills/demo/../file',
 '.hidden/'+skill,'src/server/auth','auth.json','auth.json/data','settings.css/data','settings.json','settings.css.bak',
 'src/server/auth/credentials.yml','file.exe','skills/demo/NUL.txt','folder/.gitignore/child']

test('文件与目录分别判断，选择项目或拖入目录都保留技能完整路径和忽略规则',async()=>{
 for(const name of [...allowed,'a.ps1','native.PYD'])assert.equal(api.blockedCopyPath(name),false,name)
 for(const name of denied)assert.equal(api.blockedCopyPath(name),true,name)
 for(const name of ['.agents','.agents/skills','.agents/skills/demo','src/server/auth'])
  assert.equal(api.blockedCopyPath(name,true),false,name)
 const inputs=[...allowed,'.agents/local.txt','.agents/skills/demo/no.md','.agents/skills/demo/.relayignore']
 function file(name){
  const f=new File([name.endsWith('.relayignore')?'no.md':'OK'],name.split('/').at(-1))
  Object.defineProperty(f,'webkitRelativePath',{value:'project/'+name})
  return f
 }
 const expected=allowed.map(name=>'project/'+name).sort()
 const picked=await api.pickedFiles(inputs.map(file))
 assert.deepEqual(picked.accepted.map(item=>item.path).sort(),expected)
 function directory(name,paths){
  return {name,isDirectory:true,createReader(){
   const entries=[...new Set(paths.map(s=>s.split('/')[0]))].map(leaf=>paths.includes(leaf)?
    {name:leaf,isFile:true,file:ok=>ok(file(leaf))}:directory(leaf,paths.filter(p=>p.startsWith(leaf+'/')).map(p=>p.slice(leaf.length+1))))
   return {readEntries:ok=>ok(entries.splice(0,1))}
  }}
 }
 const dropped=await api.droppedFiles({items:[{kind:'file',webkitGetAsEntry:()=>directory('project',inputs)}]})
 assert.deepEqual(dropped.accepted.map(item=>item.path).sort(),expected)
})

function prepare(source){
 for(const name of [...allowed,'.agents/local.txt','.agents/skills/stray.md']){
  const file=path.join(source,name)
  fs.mkdirSync(path.dirname(file),{recursive:true})
  fs.writeFileSync(file,'sample')
 }
}

test('工作区遍历和指定文件都识别技能目录，关闭项目技能后不再读取',()=>{
 const source=path.join(temp,'project')
 prepare(source)
 const selected=api.readProjectSource(source,{include_skills:true})
 assert.deepEqual([...selected.files.keys()].sort(),allowed.slice().sort())
 assert.equal(api.readProjectSource(source,{include_skills:true,selected:[{file:skill}]}).files.get(skill).toString(),'sample')
 const disabled=api.readProjectSource(source,{include_skills:false})
 assert.deepEqual([...disabled.files.keys()].sort(),allowed.filter(s=>!s.includes('.agents')).sort())
 assert.throws(()=>api.readProjectSource(source,{include_skills:false,selected:[{file:skill}]}))
 assert.throws(()=>api.readProjectSource(source,{selected:[{file:'.agents/local.txt'}]}))
})

test('项目技能从固定副本进入快照，经 Python 桥回收，拒绝越界与链接',async t=>{
 const source=path.join(temp,'inbox','demo'),box=path.join(temp,'box')
 fs.mkdirSync(box)
 prepare(source)
 const loaded=api.readBundle(temp,{bundle:'demo',network:'disabled'})
 assert.deepEqual([...loaded.keys()].sort(),allowed.slice().sort())
 const id=randomUUID(),vault=new api.Vault(randomBytes(32)),snapshot=path.join(temp,'snapshot')
 const restored=api.readSnapshot(snapshot,id,api.writeSnapshot(snapshot,id,loaded,vault),vault)
 assert.deepEqual(restored,loaded)
 if(process.platform==='win32'){t.diagnostic('POSIX dir_fd bridge verified under WSL');return}
 const child=spawn('python3',['-I','-B','-c',[
  'import pathlib,runpy,sys',
  'm=runpy.run_path(sys.argv[1])',
  'm["dispatch"].__globals__["root"]=pathlib.Path(sys.argv[2])',
  'm["main"]()'
 ].join('\n'),path.resolve('release/runtime/sandbox/bridge.py'),box],{stdio:['pipe','pipe','inherit']})
 t.after(()=>child.kill())
 const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]()
 const task=Object.create(api.Box.prototype)
 task.ask=async q=>{
  child.stdin.write(JSON.stringify(q)+'\n')
  return JSON.parse((await lines.next()).value)
 }
 await task.stage(restored)
 assert.deepEqual(await task.collect(),loaded)
 for(const name of denied)assert.ok((await task.ask({op:'put',name,data:'WA=='})).error,name)
 fs.writeFileSync(path.join(box,'.agents/private.txt'),'not for export')
 if(process.platform!=='win32')fs.symlinkSync(source,path.join(box,'.agents/skills/link'))
 const current=await task.ask({op:'list',path:'.agents'})
 assert.deepEqual(current.files.map(([name])=>name).sort(),allowed.filter(s=>s.startsWith('.agents/')).sort())
 assert.ok(current.omitted>0)
 child.stdin.end()
})
