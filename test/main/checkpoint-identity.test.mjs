import assert from 'node:assert/strict'
import {execFileSync,spawn} from 'node:child_process'
import {createHash} from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {createInterface} from 'node:readline'
import test from 'node:test'
import {pathToFileURL} from 'node:url'
import {build} from 'esbuild'
import {testTemp} from '../temp.mjs'

test('中间检查点只列一次原文件，回拨时间仍读取改动，旧桥和最终回收完整校验',{skip:process.platform==='win32'&&'POSIX dir_fd and checkpoint identities run in WSL'},async t=>{
 const tmp=testTemp('checkpoint-identity-')
 t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}))
 const box=path.join(tmp,'work'),outfile=path.join(tmp,'entry.mjs')
 fs.mkdirSync(box)
 await build({entryPoints:['src/box.ts'],outfile,bundle:true,platform:'node',format:'esm',packages:'external',
  define:{RELAY_REHEARSAL:'false','process.env.LOCALAPPDATA':JSON.stringify(path.join(tmp,'control'))}})
 const {Box}=await import(pathToFileURL(outfile))
 const bridge=spawn('python3',['-I','-B','-c',[
  'import pathlib, runpy, sys',
  'm = runpy.run_path(sys.argv[1])',
  'm["dispatch"].__globals__["root"] = pathlib.Path(sys.argv[2])',
  'm["main"]()'
 ].join('\n'),path.resolve('release/runtime/sandbox/bridge.py'),box],{stdio:['pipe','pipe','inherit']})
 t.after(()=>bridge.kill())
 const lines=createInterface({input:bridge.stdout})[Symbol.asyncIterator]()
 const task=Object.create(Box.prototype),calls=[]
 let legacy=false
 task.ask=async q=>{
  if(legacy)delete q.checkpoint_id
  calls.push(q.op)
  bridge.stdin.write(JSON.stringify(q)+'\n')
  const result=JSON.parse((await lines.next()).value)
  assert.ok(!result.error,result.error)
  return result
 }
 const block=Buffer.alloc(2*1024**2),tail=Buffer.of(42)
 const asset={length:block.length+1,sha256:createHash('sha256').update(block).update(tail).digest('hex'),
  text:false,*chunks(){yield block;yield tail}}
 const files=new Map([['scene.bin',asset],['sample.md',Buffer.from('old')]])
 await task.stage(files)
 assert.deepEqual(calls.splice(0),['put_block','put_block','put'])
 const checkpoint=await task.collect('checkpoint')
 assert.equal(checkpoint.get('scene.bin'),asset)
 assert.equal(checkpoint.get('sample.md'),files.get('sample.md'))
 assert.deepEqual(calls.splice(0),['list'])
 legacy=true
 await task.collect('checkpoint')
 assert.deepEqual(calls.splice(0),['list','digest','digest'])
 legacy=false
 execFileSync(process.platform==='win32'?'python':'python3',['-I','-B','-c',[
  'import os, pathlib, sys',
  'p=pathlib.Path(sys.argv[1]); before=p.stat()',
  'p.write_bytes(b"new")',
  'os.utime(p,ns=(before.st_atime_ns,before.st_mtime_ns))',
  'assert p.stat().st_mtime_ns==before.st_mtime_ns'
 ].join('\n'),path.join(box,'sample.md')])
 const changed=await task.collect('checkpoint')
 assert.equal(changed.get('sample.md').toString(),'new')
 assert.deepEqual(calls.splice(0),['list','digest','get'])
 const final=await task.collect()
 assert.equal(final.get('sample.md').toString(),'new')
 assert.equal(final.get('scene.bin'),asset)
 assert.equal(calls.filter(op=>op==='digest').length,2)
 bridge.stdin.end()
})

test('同副本重复素材只传一次，克隆独立可写，跨副本或摘要变化拒绝，旧桥传两份',{skip:process.platform==='win32'&&'POSIX dir_fd and checkpoint identities run in WSL'},async t=>{
 const tmp=testTemp('checkpoint-clone-')
 t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}))
 const box=path.join(tmp,'work'),outfile=path.join(tmp,'entry.mjs')
 fs.mkdirSync(box)
 await build({entryPoints:['src/runtime/copy-io.ts'],outfile,bundle:true,platform:'node',format:'esm',packages:'external',
  define:{RELAY_REHEARSAL:'false','process.env.LOCALAPPDATA':JSON.stringify(path.join(tmp,'control'))}})
 const {sendBlocks}=await import(pathToFileURL(outfile))
 const bridge=spawn('python3',['-I','-B','-c',[
  'import pathlib, runpy, sys',
  'g = runpy.run_path(sys.argv[1])["dispatch"].__globals__',
  'g["root"] = pathlib.Path(sys.argv[2])',
  'g["main"]()'
 ].join('\n'),path.resolve('release/runtime/sandbox/bridge.py'),box],{stdio:['pipe','pipe','inherit']})
 t.after(()=>bridge.kill())
 const lines=createInterface({input:bridge.stdout})[Symbol.asyncIterator]()
 const calls=[]
 async function ask(q){
  bridge.stdin.write(JSON.stringify(q)+'\n')
  const receipt=JSON.parse((await lines.next()).value)
  calls.push({q,receipt})
  return receipt
 }
 const asset=Buffer.alloc(2*1024**2+2,7)
 const files=new Map([['A.blend',asset],['sub/B.blend',Buffer.from(asset)]])
 await sendBlocks(files,'first',ask)
 assert.equal(calls.length,3)
 const {q,receipt}=calls.at(-1)
 t.diagnostic('Linux staging method '+receipt.method)
 assert.equal(q.clone_from,'A.blend')
 assert.equal(q.data,undefined)
 const a=path.join(box,'A.blend'),b=path.join(box,'sub/B.blend')
 assert.ok(fs.readFileSync(b).equals(asset))
 assert.notEqual(fs.statSync(a).ino,fs.statSync(b).ino)
 fs.writeFileSync(b,'changed')
 assert.ok(fs.readFileSync(a).equals(asset))
 assert.ok((await ask({...q,name:'x.blend',checkpoint_id:'other'})).error)
 assert.ok((await ask({...q,name:'x.blend',sha256:'0'.repeat(64)})).error)
 assert.equal(fs.existsSync(path.join(box,'x.blend')),false)
 fs.writeFileSync(a,Buffer.alloc(asset.length,5))
 assert.ok((await ask({...q,name:'x.blend'})).error)
 assert.equal(fs.existsSync(path.join(box,'x.blend')),false)
 let legacyBlocks=0
 await sendBlocks(files,'old',async q=>{
  assert.equal(q.clone_from,undefined)
  legacyBlocks++
  return {next:q.offset+Buffer.from(q.data,'base64').length}
 })
 assert.equal(legacyBlocks,4)
 await assert.rejects(sendBlocks(files,'bad',async q=>q.clone_from?{next:q.size,sha256:'0'.repeat(64),method:'copy'}:
  {next:q.offset+Buffer.from(q.data,'base64').length,clone_staged:1}),/校验/)
 bridge.stdin.end()
})
