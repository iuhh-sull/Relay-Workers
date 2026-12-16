import {test} from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {randomUUID} from 'node:crypto'
import {desk,sandbox} from '../demo/helpers.mjs'

async function getModule(source){
 const bundle=await build({stdin:{resolveDir:process.cwd(),contents:source},bundle:true,write:false,platform:'node',format:'esm'})
 return import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'))
}
const {submissionBody,readUpload}=await getModule("export {submissionBody} from './frontend/components/submissions.ts';export {readUpload} from './src/application/upload.ts';")
const make=size=>({file:'input.bin',blob:new File([new Uint8Array(size)],'input.bin')})
const plan=files=>({provider:'xingchi',access:'read',task:'仅查看副本大小',files})
test('按长度流式接收选中副本，拆分帧、截断、篡改和额外字节均可核对',async()=>{
 const data=(await submissionBody(plan([make(321)]))).encode(randomUUID())
 const buf=Buffer.from(await data.arrayBuffer())
 async function* chunks(buf){
   for(let i=0;i<buf.length;i+=3)yield buf.subarray(i,i+3)
 }
 const {content}=await readUpload(chunks(buf))
 assert.deepEqual(content,[Buffer.alloc(321)])
 for(const changed of [buf.subarray(0,-1),Buffer.concat([buf,Buffer.of(1)]),Buffer.concat([buf.subarray(0,-1),Buffer.of(1)])]){
  await assert.rejects(readUpload(chunks(changed)),/中断|清单|变化/)
 }
})
test('实际工作台 HTTP 接收大于 8 MiB 的副本，未确认不启动，重复投递只产生一个任务',async t=>{
 const ctx=sandbox(t)
 const {post,base}=await desk(t,ctx,false)
 const cookie=(await fetch(base)).headers.get('set-cookie').split(';')[0]
 const size=process.env.RELAY_LARGE_TEST==='1'?32*1024*1024:8*1024*1024+1
 const list=process.env.RELAY_LARGE_TEST==='1'?[make(size),{...make(size),relative_path:'sub/input.bin'}]:[make(size)]
 const body=(await submissionBody(plan(list))).encode(randomUUID())
 const submit=async()=>{
  const res=await fetch(base+'new',{method:'POST',body,headers:{cookie,origin:new URL(base).origin}})
  const data=await res.json()
  assert.equal(res.status,200,data.error)
  return data.id
 }
 const id=await submit()
 assert.equal(id,await submit())
 const d=await post('detail',{id})
 assert.equal(d.status,'awaiting_confirmation')
 assert.deepEqual(d.inputs.map(f=>f.bytes),list.map(()=>size))
 assert.equal((await post('list')).jobs.length,1)
 t.diagnostic('实际提交字节 '+list.length*size)
})
