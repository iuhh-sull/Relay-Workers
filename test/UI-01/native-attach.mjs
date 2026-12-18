import test from 'node:test'
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {setTimeout as delay} from 'node:timers/promises'
import fs from 'node:fs'
import path from 'node:path'
import {build} from 'esbuild'
import {WebSocket} from 'ws'
import {testTemp} from '../temp.mjs'
import {ptyFixture,until} from './pty-fixture.mjs'

// Replace only the Windows window launcher with an actual Linux pseudoterminal.
// The desk, attached client, session, CLI, ticket and browser are real.
test('接管本地 CLI 复用同一个 PTY，拒绝重复票据，关窗自动归还并可页内接管',{timeout:32000},async t=>{
 const tmp=testTemp('native-window-'),entry=path.join(tmp,'client.mjs')
 let child,url,authorization,output=''
 await build({stdin:{resolveDir:process.cwd(),contents:
  "import {attachTerminal} from './src/terminal/attach.ts';await attachTerminal(process.argv[3]);"},
  outfile:entry,bundle:true,format:'esm',platform:'node',packages:'external'})
 const launcher={name:'linux-console',setup(b){
  b.onLoad({filter:/\/src\/panel\.ts$/},args=>({loader:'ts',
   contents:fs.readFileSync(args.path,'utf8').replace("native_terminal:process.platform==='win32'","native_terminal:!!s")}))
  b.onLoad({filter:/\/src\/terminal\/native-window\.ts$/},args=>({loader:'ts',
   contents:fs.readFileSync(args.path,'utf8').replace('private start:Launcher=launch','private start:Launcher=globalThis.openTestConsole')}))
 }}
 globalThis.openTestConsole=async(id,target,token)=>{
  url=target;authorization='Bearer '+token
  child=spawn('/usr/bin/python3',['-I','-c','import pty,sys;pty.spawn(sys.argv[1:])',process.execPath,entry,'attach',id],
   {cwd:tmp,env:{RELAY_ATTACH_URL:url,RELAY_ATTACH_TOKEN:token,HOME:tmp,LANG:'C.UTF-8',PATH:'/bin:/usr/bin'}})
  child.stdout.setEncoding('utf8').on('data',data=>output+=data)
 }
 t.after(()=>{child?.kill();delete globalThis.openTestConsole;fs.rmSync(tmp,{recursive:true,force:true})})
 const f=await ptyFixture(t,false,undefined,[launcher])
 const {page,seen}=await f.open('接管')
 await page.click('#content [data-do=confirm]')
 await page.click('#submit')
 await until(()=>f.record().status==='answered')
 const original=f.pid()
 const take=page.locator('#take')
 await page.setViewportSize({width:360,height:800})
 await page.locator('#tabs .chosen[data-arg=chat]').waitFor()
 assert.ok(await page.locator('#console').isHidden())
 assert.ok(await take.evaluate(el=>el.classList.contains('primary')&&el.getBoundingClientRect().right<=innerWidth))
 await take.filter({hasText:'接管到本地 CLI'}).waitFor()
 const response=page.waitForResponse(r=>r.url()===f.base+'attach')
 await take.click()
 const reply=await response
 assert.deepEqual(await reply.json(),{ok:true})
 await page.locator('#tabs [data-arg=terminal]').click()
 await page.locator('#owner').filter({hasText:'本地 CLI 已接管'}).waitFor()
 await until(()=>output.includes('REPLY_NO_1'))
 const status=await new Promise((resolve,reject)=>{
  const ws=new WebSocket(url,{headers:{authorization}})
  ws.once('unexpected-response',(_,res)=>{res.resume();resolve(res.statusCode)})
  ws.once('error',reject)
  ws.once('open',()=>{ws.close();reject(Error('重复凭据获准访问'))})
 })
 assert.equal(status,403)
 child.stdin.write('local7')
 await page.locator('#xterm .xterm-rows').filter({hasText:'local7'}).waitFor()
 assert.equal(seen.keys,0)
 // Wait for the CLI's paste burst window before sending a separate Enter.
 await delay(350)
 child.stdin.write('\r')
 try{await until(()=>f.record().reply===2)}catch(error){
  t.diagnostic(JSON.stringify({status:f.record().status,activity:f.record().activity.slice(-3),requests:f.requests.length,
   view:(await page.locator('#xterm .xterm-rows').innerText()).slice(-380)}))
  throw error
 }
 assert.equal(f.requests.at(-1),'local7')
 assert.equal(f.pid(),original)
 child.kill()
 await until(()=>!f.record().context.terminal.controlled)
 await page.locator('#takeInline').click()
 await page.locator('#owner').filter({hasText:'已接管'}).waitFor()
 assert.equal(f.pid(),original)
 assert.equal(f.requests.length,2)
 assert.deepEqual(f.errors,[])
 await page.locator('#terminalTake').click()
})
