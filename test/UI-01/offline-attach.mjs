import {WebSocket} from 'ws'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {ptyFixture,until} from './pty-fixture.mjs'

test('离线中断时一次接管即恢复原任务并启动系统终端',{timeout:30000},async t=>{
 let launchId,socket
 const adapter={name:'capture-native',setup(b){
  b.onLoad({filter:/\/src\/panel\.ts$/},args=>({loader:'ts',
   contents:fs.readFileSync(args.path,'utf8')
    .replace("can_native_attach=process.platform==='win32'","can_native_attach=true")
    .replace("native_terminal:process.platform==='win32'","native_terminal:true")}))
  b.onLoad({filter:/\/src\/terminal\/native-window\.ts$/},args=>({loader:'ts',
   contents:fs.readFileSync(args.path,'utf8').replace('private start:Launcher=launch','private start:Launcher=globalThis.testLauncher')}))
 }}
 globalThis.testLauncher=async (id,url,token)=>{launchId=id;socket=new WebSocket(url,{headers:{authorization:'Bearer '+token}});socket.on('open',()=>socket.send(JSON.stringify({op:'watch',after:0})))}
 t.after(()=>{socket?.close();delete globalThis.testLauncher})
 const f=await ptyFixture(t,false,undefined,[adapter])
 const r=f.record()
 r.status='interrupted'
 r.context.binding=f.api.bindingFingerprint(r)
 r.context.terminal={pending:[],uncertain:false,halted:true}
 r.context.recoveryCause='review'
 r.interactions=1
 f.api.persist(r)
 const {page}=await f.open('离线接管')
 await page.setViewportSize({width:360,height:800})
 const take=page.locator('#take')
 await take.filter({hasText:'接管到本地 CLI'}).waitFor()
 const response=page.waitForResponse(res=>res.url()===f.base+'attach')
 await take.click()
 const res=await response
 assert.deepEqual(await res.json(),{ok:true})
 await until(()=>f.record().status==='answered')
 assert.equal(launchId,f.id)
 assert.equal(f.requests.length,1)
 assert.equal(f.record().context.lastRecovery.replayed,false)
 assert.deepEqual(f.errors,[])
})
