import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID,createHash} from 'node:crypto'
import {Readable} from 'node:stream'
import {pathToFileURL} from 'node:url'
import {setTimeout as delay} from 'node:timers/promises'
import {build} from 'esbuild'
import {testTemp} from '../temp.mjs'

const hash=data=>createHash('sha256').update(data).digest('hex')
const scene=Buffer.from('BLENDER-v503-test')
const png=Buffer.from('89504e470d0a1a0a0000000d4948445200000020000000200802000000fc18eda30000001949444154789cedc101010000008220ffaf6e48400100000000bf010c200001b52ccbf00000000049454e44ae426082','hex')

async function setup(t) {
 const temp=testTemp('test-render-')
 const file=path.join(temp,'test.mjs')
 await build({stdin:{contents:`
   export {renderAction,renderFile,renderBusy,cancelRenders} from './src/application/render.ts'
   export {decodeFrame} from './src/application/render-engine.ts'
   export {create,read,persist,dir,closeStorage} from './src/state.ts'
   export {jobInput} from './src/policy.ts'
   export {computeProfile} from './src/config/compute.ts'
   export {computeUsage} from './src/orchestration/compute.ts'
 `,resolveDir:process.cwd()},outfile:file,bundle:true,platform:'node',format:'esm',packages:'external',target:'node24',
 define:{'process.env.LOCALAPPDATA':JSON.stringify(temp),RELAY_REHEARSAL:'false'},
 plugins:[{name:'offline-render',setup(b){
   b.onLoad({filter:/[\\/]src[\\/]application[\\/]render-engine\.ts$/},args=>{
    const contents=fs.readFileSync(args.path,'utf8')
    const start=contents.indexOf(' if(process.platform!==')
    assert.ok(start>0)
    return {loader:'ts',contents:contents.slice(0,start)+' return globalThis.mockRender(req,scene,signal,notify)\n}'}
  })
 }}]})
 fs.writeFileSync(path.join(temp,'profiles.json'),JSON.stringify({
  providers:{demo:{baseURL:'https://example.invalid/v1',secret:'EXAMPLE_ONLY',model:'sim',backend:'codex'}},
  roles:{general:'offline'}
 }))
 assert.match(fs.readFileSync(file,'utf8'),/globalThis\.mockRender/,'offline renderer must be installed')
 const a=await import(pathToFileURL(file))
 t.after(()=>{a.cancelRenders();a.closeStorage();delete globalThis.mockRender;fs.rmSync(temp,{recursive:true,force:true})})
 const create=(gpu='hybrid',command_review=false)=>{
  const job=a.jobInput.parse({task:'Offline test',classification:'approved-copy',tools:['filesystem','shell'],
   workspace:'isolated-copy',provider:'demo',approved_providers:['demo'],command_review})
  const r=a.create(randomUUID(),job,'demo',new Map([['scene.blend',scene],['unused.txt',Buffer.from('ignored')]]))
  r.compute=a.computeProfile({gpu,memory_gib:16,cpu_percent:450,vram_mib:3000})
  r.status='answered'
  a.persist(r)
  return r.id
 }
 return {a,create}
}

test('渲染授权、回执去重、取消与独立 PNG 回收，使用模拟渲染器',async t=>{
 const {a,create}=await setup(t)
 const job_id=create()
 const list=()=>a.renderAction({op:'list',job_id})
 const start=(id=randomUUID(),job=job_id)=>({op:'start',job_id:job,scene:'scene.blend',operation_id:id,width:32,height:32})
 const q=start()
 assert.equal((await a.renderAction(start(randomUUID(),create('off')))).error,'disabled')
 assert.equal((await a.renderAction(start(randomUUID(),create('auto',true)))).error,'restricted')
 assert.deepEqual((await list()).inputs,['scene.blend'])
 assert.equal((await a.renderAction({...q,scene:'wrong.blend'})).error,'scene')
 await assert.rejects(a.renderAction({...q,script:'not allowed'}))
 let count=0
 globalThis.mockRender=async(req,source,signal,notify)=>{
  count++
  assert.deepEqual(source,scene)
  assert.equal(req.mode,'hybrid')
  assert.equal(req.cpu_percent,450)
  assert.equal(req.memory_gib,16)
  notify({progress:55,device:'NVIDIA RTX 5080 + CPU',engine:'OPTIX',mode:'hybrid'})
  await delay(40,undefined,{signal})
  return {data:png,sha256:hash(png),report:{mode:'hybrid',device:'NVIDIA RTX 5080 + CPU',engine:'OPTIX'}}
 }
 assert.equal((await a.renderAction(q)).status,'running')
 assert.equal((await a.renderAction(q)).progress,55)
 assert.equal((await a.renderAction(start())).error,'busy')
 assert.equal(count,1)
 assert.equal(a.computeUsage().used.memory_gib,16)
 for(let i=0;i<50&&a.renderBusy();i++)await delay(10)
 assert.equal(a.computeUsage().used.memory_gib,0)
 const done=await a.renderAction(q)
 assert.equal(done.status,'completed')
 assert.equal(done.progress,100)
 assert.equal(count,1)
 assert.equal(done.sha256,hash(png))
 const ref={job_id,id:q.operation_id,sha256:done.sha256}
 assert.deepEqual(a.renderFile(ref).data,png)
 assert.throws(()=>a.renderFile({...ref,sha256:'a'.repeat(64)}))
 const output=path.join(a.dir(job_id),'render-'+q.operation_id+'.bin')
 assert.ok(!fs.readFileSync(output).includes(png))
 fs.appendFileSync(output,'!')
 assert.throws(()=>a.renderFile(ref))
 const next=start()
 await a.renderAction(next)
 assert.equal((await a.renderAction({op:'cancel',job_id,operation_id:q.operation_id})).status,'completed')
 assert.equal((await list()).current.status,'running')
 assert.equal((await a.renderAction({op:'cancel',job_id,operation_id:next.operation_id})).status,'cancelled')
 for(let i=0;i<50&&a.renderBusy();i++)await delay(10)
 assert.equal(a.computeUsage().items.length,0)
 assert.equal((await list()).current.status,'cancelled')
})

test('渲染二进制回包可分段，只接受匹配的单帧和设备',async t=>{
 const {a}=await setup(t)
 const meta={done:true,mode:'gpu',engine:'OPTIX',device:'NVIDIA RTX 5080',bytes:png.length,sha256:hash(png)}
 const req={op:'start',mode:'gpu',backend:'auto',width:32,height:32}
 const run=(fields,bytes,events=[])=>{
  const b=Buffer.concat([Buffer.from('{"progress":23}\n'+JSON.stringify(fields)+'\n'),bytes])
  return a.decodeFrame(Readable.from([b.subarray(0,3),b.subarray(3,38),b.subarray(38)]),req,e=>events.push(e))
 }
 const events=[]
 assert.deepEqual((await run(meta,png,events)).data,png)
 assert.deepEqual(events,[{progress:23}])
 await assert.rejects(run({...meta,engine:'CPU'},png))
 await assert.rejects(run({...meta,device:'/path/with/line\nbreak'},png))
 await assert.rejects(run(meta,Buffer.concat([png,Buffer.alloc(2)])))
 await assert.rejects(run({...meta,sha256:'3'.repeat(64)},png))
})
