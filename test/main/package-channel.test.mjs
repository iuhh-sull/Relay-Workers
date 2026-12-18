import {test} from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import path from 'node:path'
import fs from 'node:fs'
import {Readable} from 'node:stream'
import {createInterface} from 'node:readline'
import {spawn,execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {build} from 'esbuild'
import {testTemp} from '../temp.mjs'
const execute=promisify(execFile)

async function setup(t){
 const tmp=testTemp('registry-')
 t.after(()=>fs.rmSync(tmp,{force:true,recursive:true}))
 const module=path.join(tmp,'client.mjs')
 await build({entryPoints:['src/transport/package-download.ts'],format:'esm',platform:'node',packages:'external',bundle:true,outfile:module})
 return {...await import(module),tmp}
}
function contents(bytes){
 const data=Buffer.from(bytes)
 return Object.assign(Readable.from([data]),{statusCode:200,headers:{'content-length':String(data.length)}})
}
test('only authorized public hosts are eligible, files stream by request ID and client headers stay private',async t=>{
 const {PackageDownloads,registryTarget}=await setup(t)
 for(const bad of ['/127.0.0.1/x','/registry.npmjs.org:444/a','/registry.npmjs.org/a?token=one','/registry.npmjs.org/a/../b','/registry.npmjs.org/%2e%2e/b','/pypi.org/login','/example.org/file','/server.local/file','/files.pythonhosted.org@host/file','//host/file']){
  assert.equal(registryTarget(bad),undefined,bad)
 }
 assert.equal(registryTarget('/registry.npmjs.org/@scope%2fname').hostname,'registry.npmjs.org')
 assert.equal(registryTarget('/mirror.example.org/wheel',['mirror.example.org']).protocol,'https:')
 const frames=[],sent=[]
 let grant=true
 const c=new PackageDownloads(undefined,()=>grant,async frame=>{frames.push(frame)},async(url,headers)=>{
   sent.push({url,headers})
   if(url.pathname==='/a')await new Promise(resolve=>setTimeout(resolve,20))
   return contents(JSON.stringify({dist:{tarball:'https://registry.npmjs.org/'+url.pathname.slice(1)+'/-/file.tgz'}}))
 })
 const input=n=>({id:n.repeat(32),path:'/registry.npmjs.org/'+n,headers:{Authorization:'must not forward'}})
 await Promise.all([c.handle(input('a')),c.handle(input('b'))])
 assert.equal(frames[0].id,input('b').id)
 for(const n of ['a','b']){
  const group=frames.filter(f=>f.id===input(n).id)
  assert.equal(group.at(-1).end,true)
  assert.equal(JSON.parse(Buffer.from(group[1].data,'base64')).dist.tarball,'http://127.0.0.1:1039/registry.npmjs.org/'+n+'/-/file.tgz')
 }
 grant=false
 await c.handle(input('c'))
 assert.equal(frames.at(-1).status,403)
 assert.equal(sent.length,2)
 assert.ok(sent.every(r=>!('Authorization' in r.headers)))
 c.close()
})

const sources=process.env.RELAY_PACKAGE_FIXTURES
test('real pip and npm install over concurrent guest downloads using verified offline registry fixtures',{skip:!sources,timeout:35000},async t=>{
 const {PackageDownloads,tmp}=await setup(t)
 const src=path.resolve(sources)
 const work=path.join(tmp,'workspace')
 fs.mkdirSync(work)
 const python=`
import sys, pathlib, runpy, json, os
service=runpy.run_path('release/runtime/sandbox/registry.py')
registry=service['Registry']()
try:
 tools=runpy.run_path('release/runtime/sandbox/command.py')
 tools['workspace_environment'](sys.argv[1], True, True)
 keys=['PATH','HOME','PIP_INDEX_URL','PIP_TRUSTED_HOST','PIP_DISABLE_PIP_VERSION_CHECK','PIP_TARGET','npm_config_registry','npm_config_prefix','npm_config_audit','npm_config_fund','npm_config_update_notifier']
 service['emit'](json.dumps(dict(env={k:os.environ[k] for k in keys})))
 for raw in registry.lines(sys.stdin.buffer): pass
finally: registry.close()
`
 const child=spawn('python3',['-I','-B','-c',python,work],{stdio:['pipe','pipe','inherit']})
 t.after(()=>{if(child.exitCode===null)child.kill()})
 const lines=createInterface({input:child.stdout})
 const log=[]
 const downloads=new PackageDownloads(undefined,()=>true,frame=>new Promise((resolve,reject)=>{
  child.stdin.write(JSON.stringify({registry_reply:frame})+'\n',e=>e?reject(e):resolve())
 }),async url=>{
  const key=url.hostname+url.pathname
  log.push(key)
  const file=key==='registry.npmjs.org/is-number'?'is-number.json':
   key==='registry.npmjs.org/is-number/-/is-number-7.0.0.tgz'?'is-number.tgz':
   key==='pypi.org/simple/six/'?'six.json':
   key.endsWith('/six-1.17.0-py2.py3-none-any.whl.metadata')?'six.metadata':
   key.endsWith('/six-1.17.0-py2.py3-none-any.whl')?'six.whl':undefined
  if(!file)return Object.assign(contents(''),{statusCode:404})
  return contents(fs.readFileSync(path.join(src,file)))
 })
 const env=await new Promise((resolve,reject)=>{
  child.once('exit',code=>reject(Error('Registry failed '+code)))
  lines.on('line',line=>{
   const message=JSON.parse(line)
   if(message.env)resolve(message.env)
   else downloads.handle(message.registry_request).catch(reject)
  })
 })
 fs.writeFileSync(path.join(work,'package.json'),'{"name":"workspace-example","version":"1.0.0"}')
 const opt={cwd:work,timeout:26000,env:{...env,PYTHONPATH:path.join(src,'pip.whl'),PYTHONUTF8:'1',PYTHONDONTWRITEBYTECODE:'1'}}
 try{
  await Promise.all([
   execute('python3',['-m','pip','install','--no-deps','--no-cache-dir','--retries','0','six==1.17.0'],opt),
   execute('npm',['install','--ignore-scripts','--fetch-retries=0','is-number@7.0.0'],opt)
  ])
  assert.equal((await execute('python3',['-c','import six; print(six.__version__)'],{...opt,env:{...opt.env,PYTHONPATH:env.PIP_TARGET}})).stdout.trim(),'1.17.0')
  assert.equal((await execute('node',['-p','require("is-number")("12")'],opt)).stdout.trim(),'true')
  assert.ok(log.length===4||log.length===5)
 }finally{
  t.diagnostic('Private HTTP requests: '+log.map(x=>x.split('/')[0]).join(' / '))
  downloads.close()
  child.stdin.end()
  await once(child,'exit')
 }
})
