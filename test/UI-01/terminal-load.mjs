import test from 'node:test'
import assert from 'node:assert/strict'
import {ptyFixture,until} from './pty-fixture.mjs'

// Keep the real workbench, WebSocket client and xterm. Replace just the live
// task and terminal peer so output volume never depends on a model or a PTY.
test('大量连续终端输出期间仍可输入，末行完整且滚动区只挂载可见行',{timeout:30000},async t=>{
  const f=await ptyFixture(t)
  const {page,css}=await f.open('terminal-load')
  await page.route('**/detail',async route=>{
    const response=await route.fetch()
    await route.fulfill({response,json:{...await response.json(),status:'answered',live:true,backend:'codex'}})
  })
  await page.route('**/control',route=>route.fulfill({json:{generation:1,expiresAt:Date.now()+60000}}))

  const rows=32,batch=512,total=batch*64
  const tail='输出完毕 END-'+total
  const keys=[],errors=[]
  let sent=0,seen=-1,bytes=0,next
  await page.routeWebSocket('**/terminal/'+f.id,ws=>{
    // Like terminalSocket, wait for a "seen" receipt before each new screen.
    const screen=items=>ws.send(JSON.stringify({op:'screen',live:true,n:sent,items}))
    next=()=>{
      const items=Array.from({length:batch},()=>{
        const n=++sent
        const raw=Buffer.from('\x1b[36mstep '+n+'\x1b[0m  '+'.'.repeat(64)+'\r\n'+(n===total?tail:''))
        bytes+=raw.length
        return {n,rows,cols:96,data:raw.toString('base64')}
      })
      screen(items)
    }
    ws.onMessage(raw=>{
      const msg=JSON.parse(raw)
      if(msg.op==='watch')screen([])
      if(msg.op==='seen'){
        if(msg.n!==sent||msg.n<=seen)errors.push({sent,seen,received:msg.n})
        seen=msg.n
        if(seen>0&&seen<total)next()
      }
      if(msg.op==='keys'){
        keys.push({input:msg.input,seen,at:performance.now()})
        ws.send(JSON.stringify({op:'ack',seq:msg.seq}))
      }
    })
  })
  await page.reload({waitUntil:'domcontentloaded'})
  await page.addStyleTag({content:css})
  await page.click('#tabs [data-arg=terminal]')
  await until(()=>seen===0)
  await page.click('#terminalTake')
  await page.locator('#owner').filter({hasText:'已接管'}).waitFor()
  const lines=page.locator('#xterm .xterm-rows')
  const start=performance.now()
  next()
  await until(()=>seen>0)
  const press=performance.now()
  await page.keyboard.press('x')
  await until(()=>keys.length>0,2000,'输出期间未收到按键')
  assert.equal(keys[0].input,'x')
  assert.ok(keys[0].seen>0&&keys[0].seen<total,'按键应在输出结束前送达')
  await page.click('#termFind')
  await page.locator('#termQuery').waitFor()
  assert.ok(seen<total,'输出期间应能打开终端内查找')
  await until(()=>seen===total,12000,'终端未确认最后一批画面')
  await lines.filter({hasText:tail}).waitFor()
  const elapsed=performance.now()-start
  const measure=()=>lines.evaluate(el=>({rows:el.childElementCount,nodes:el.querySelectorAll('*').length}))
  const end=await measure()
  assert.equal(end.rows,rows)
  assert.ok(end.nodes<rows*10)
  assert.match(await page.innerText('#frames'),new RegExp('序号 '+total+'\\b'))
  assert.doesNotMatch(await page.innerText('#frames'),/缺帧/)
  await page.fill('#termQuery','step '+(total-4000))
  await lines.filter({hasText:'step '+(total-4000)}).waitFor()
  const scrolled=await measure()
  assert.equal(scrolled.rows,rows)
  assert.ok(scrolled.nodes<rows*10)
  assert.equal(keys.length,1)
  assert.deepEqual([...f.errors,...errors],[])
  assert.equal(f.requests.length,0)
  t.diagnostic(JSON.stringify({frames:seen,bytes,elapsed_ms:Math.round(elapsed),end,scrolled,
    key_received_ms:Math.round(keys[0].at-press),key_after_frame:keys[0].seen}))
})
