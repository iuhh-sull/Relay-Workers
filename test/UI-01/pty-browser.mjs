// This suite uses wall-clock lease expiry and a real foreground Linux PTY.
import test from 'node:test'
import assert from 'node:assert/strict'
import {setTimeout as delay} from 'node:timers/promises'
import path from 'node:path'
import fs from 'node:fs'
import {ptyFixture,until} from './pty-fixture.mjs'

const evidence=process.env.RELAY_PTY_EVIDENCE
if(evidence)assert.match(evidence,/^[\w-]{1,80}$/)
const folder=evidence&&path.resolve('development/screenshots',evidence)
if(folder)fs.mkdirSync(folder,{recursive:true})

async function afterRelease(page,record){
  await page.locator('#owner').filter({hasText:'只读观察'}).waitFor()
  // The close confirmation is pinned to the event displayed when it
  // opens. Wait for the persisted lease change to reach this page.
  await until(()=>!record().context?.terminal?.controlled)
  const event=record().event
  await page.locator('#insights').filter({hasText:new RegExp('事件 '+event+'(?![0-9])')}).waitFor()
}

async function openAnswered(t){
  const fixture=await ptyFixture(t)
  const {page,seen}=await fixture.open('单页')
  await page.click('#content [data-do=confirm]')
  await page.click('#submit')
  await until(()=>fixture.record().status==='answered')
  await page.click('#tabs [data-arg=terminal]')
  await page.locator('#frames').filter({hasText:/序号 [1-9]/}).waitFor()
  await delay(1200)
  await page.click('#terminalTake')
  await page.locator('#owner').filter({hasText:'已接管'}).waitFor()
  const finish=async()=>{
    await page.click('#terminalTake')
    await afterRelease(page,fixture.record)
    await page.click('#info [data-do=close]')
    await page.click('#submit')
  }
  return {...fixture,page,seen,finish}
}

test('仅接管和归还，不输入任何文字也能保存结束',{timeout:30000},async t=>{
  const {record,requests,seen,finish,errors}=await openAnswered(t)
  await delay(850)
  await finish()
  try{
    await until(()=>record().status==='completed'&&!record().pid,3500,'未输入文字，保存结束仍未完成')
    assert.equal(requests.length,1)
    assert.equal(seen.keys,0)
    assert.deepEqual(seen.finish,[200])
    assert.deepEqual(errors,[])
  }finally{
    t.diagnostic('无键盘操作 · '+JSON.stringify(seen)+' · 末项活动 '+record().activity.at(-1))
  }
})

test('输入真实文字但还未按 Enter 时，归还并申请结束仍保留原终端',{timeout:30000},async t=>{
  const {page,record,pid,requests,seen,finish,errors}=await openAnswered(t)
  const initial=pid()
  await page.locator('#xterm textarea').pressSequentially('pending7',{delay:150})
  await page.locator('#xterm .xterm-rows').filter({hasText:'pending7'}).waitFor()
  await finish()
  await until(()=>record().activity.at(-1).includes('已保留终端'))
  assert.equal(record().status,'answered')
  assert.equal(requests.length,1)
  assert.ok(seen.keys>0)
  assert.deepEqual(seen.finish,[200])
  assert.equal(pid(),initial)
  assert.ok(process.kill(initial,0))
  assert.deepEqual(errors,[])
})

test('接管中取消任务后，运行租约、进程标记、控制权和调度容量一并核对',{timeout:30000},async t=>{
  const {api,id,record,page,requests,errors}=await openAnswered(t)
  const before=await until(()=>record().context?.terminal?.controlled&&record())
  const leased=()=>!!api.store().db.prepare('SELECT 1 FROM leases WHERE job=?').get(id)
  const remaining=()=>api.scheduling(record()).provider_slots
  const slots=remaining()
  assert.ok(leased())
  await page.locator('#insights').filter({hasText:'事件 '+before.event}).waitFor()
  await page.click('#info [data-do=cancel]')
  await page.click('#submit')
  await until(()=>record().status==='cancelled'&&!leased())
  const notices=api.eventsSince(id,before.event).flatMap(e=>e.notifications??[]).map(n=>n.kind)
  const after=record()
  t.diagnostic(JSON.stringify({status:after.status,leased:leased(),slotsBefore:slots,slotsAfter:remaining(),
    pidPresent:!!after.pid,controlled:after.context.terminal.controlled,notices}))
  // Taking control of an answered terminal keeps its process lease, but
  // the idle response no longer reserves a provider slot.
  assert.equal(remaining(),slots)
  assert.equal(after.pid,undefined)
  assert.equal(after.context.terminal.controlled,false)
  assert.equal(api.readCheckpoint(id).record.pid,undefined)
  assert.equal(notices.filter(kind=>kind==='resource.released').length,1)
  assert.equal(notices.filter(kind=>kind==='control.released').length,1)
  assert.equal(requests.length,1)
  assert.deepEqual(errors,[])
})

test('另一页面归还后旧结束确认不能直接提交，重新核对后仅发一次',{timeout:30000},async t=>{
  const {open,page,record,errors,requests}=await openAnswered(t)
  await until(()=>record().context?.terminal?.controlled)
  const other=await open('观察者')
  await other.page.click('#info [data-do=close]')
  await other.page.locator('#dialogTitle').filter({hasText:'保存并结束'}).waitFor()
  const old=record().event
  await page.click('#terminalTake')
  await afterRelease(page,record)
  assert.ok(record().event>old)
  await other.page.locator('#insights').filter({hasText:'事件 '+record().event}).waitFor()
  await other.page.click('#submit')
  await other.page.locator('#formError').filter({hasText:'重新选择「保存并结束」'}).waitFor()
  assert.deepEqual(other.seen.finish,[])
  assert.equal(record().status,'answered')
  await other.page.click('#modal footer [data-do=dismiss]')
  await other.page.click('#info [data-do=close]')
  await other.page.locator('#fields').filter({hasText:'事件 '+record().event}).waitFor()
  await other.page.click('#submit')
  await until(()=>record().status==='completed'&&!record().pid)
  assert.deepEqual(other.seen.finish,[200])
  assert.equal(requests.length,1)
  assert.deepEqual(errors,[])
})

test('双窗口接管、失联、租约与宽限、重连、归还和历史快照 · 官方 Linux CLI + 本机合成响应',
      {timeout:90000},async t=>{
  const {api,id,record,pid,errors,base,requests,open}=await ptyFixture(t)
  const pages=[await open('甲'),await open('乙')]
  const see=(view,selector,text)=>view.page.locator(selector).filter({hasText:text}).first().waitFor()
  const tab=async view=>{
    await view.page.click('#tabs [data-arg=terminal]')
    await see(view,'#frames',/序号 [1-9]/)
  }
  const capture=async(view,label)=>{
    if(!folder)return
    await view.page.evaluate(()=>document.fonts.ready)
    await view.page.screenshot({path:path.join(folder,label+'.png')})
  }
  const control=async(view,op='acquire')=>{
    const next=view.page.waitForResponse(r=>r.url()===base+'control'&&r.request().postDataJSON().op===op)
    await view.page.click('#terminalTake')
    const res=await next
    return {view,status:res.status(),...await res.json()}
  }
  const answered=async n=>{
    await until(()=>{
      const r=record()
      if(r.error)throw Error('本机任务 '+r.status+' · '+r.error)
      return r.status==='answered'&&r.reply===n
    },10000,'等待第 '+n+' 个答复超时')
    assert.equal(record().result.answer,'REPLY_NO_'+n)
    assert.equal(requests.length,n)
  }
  const type=async(view,text,n)=>{
    await see(view,'#owner','已接管')
    const terminal=view.page.locator('#xterm textarea')
    await terminal.pressSequentially(text,{delay:150})
    // Resizing the PTY can leave the CLI waiting for terminal reports. A
    // human sees the composed line before pressing Enter. Also wait for
    // that actual echo here, not just the HTTP keyboard acknowledgements.
    await see(view,'#xterm .xterm-rows',text)
    await delay(350)
    await terminal.press('Enter')
    await answered(n)
    assert.equal(requests.at(-1),text)
    assert.ok(view.seen.keys>0)
  }
  const observer=async view=>{
    await see(view,'#owner','只读观察')
    const before=view.seen.keys
    await view.page.locator('#xterm textarea').press('x')
    await delay(300)
    assert.equal(view.seen.keys,before,'观察页不可发送按键')
  }
  try{
    const firstPage=pages[0].page
    await Promise.all(pages.map(view=>see(view,'#identity','待确认')))
    await firstPage.click('#content [data-do=confirm]')
    await firstPage.click('#submit')
    await answered(1)
    await Promise.all(pages.map(view=>see(view,'#identity','已答复')))
    await Promise.all(pages.map(tab))
    await delay(1200) // Wait for title and startup terminal queries before keyboard input.
    const initialPid=pid(),generation=record().generation
    const sameProcess=()=>{
      assert.equal(pid(),initialPid)
      assert.equal(record().generation,generation)
      assert.ok(process.kill(initialPid,0))
    }
    sameProcess()
    assert.ok(pages.every(view=>view.seen.updates>0))
    assert.ok(pages.every(view=>view.seen.sockets===1&&view.seen.httpScreens===0))
    t.diagnostic('两个独立浏览器上下文经同一本机 HTTP 服务和 SSE 观察同一终端。实测 isatty 为真。')
    const attempts=await Promise.all(pages.map(view=>control(view)))
    assert.deepEqual(attempts.map(r=>r.status).sort(),[200,400])
    const granted=attempts.find(r=>r.status===200),denied=attempts.find(r=>r.status===400)
    const a=granted.view,b=denied.view
    assert.match(denied.error,/其他页面接管/)
    await observer(b)
    await type(a,'alpha5',2)
    await capture(a,'01-controlled')
    await capture(b,'02-observer')
    t.diagnostic('同时点击接管，只允许一个页面输入。另一页面收到 HTTP 400，xterm 未发送观察者按键。')
    const renewed=await a.page.waitForResponse(r=>r.url()===base+'control'&&r.request().postDataJSON().op==='renew',{timeout:12000})
    const lease=await renewed.json()
    assert.equal(renewed.status(),200)
    assert.equal(lease.generation,granted.generation)
    assert.ok(lease.expiresAt>granted.expiresAt)
    // Chromium offline emulation can leave existing loopback sockets open.
    await a.context.setOffline(true)
    a.drop()
    await until(()=>a.seen.failed>0,4000,'切换离线后没有观察到画面读取失败')
    await see(a,'#owner','只读观察')
    await see(a,'#frames','正在重连')
    await capture(a,'03-disconnected')
    assert.equal((await control(b)).status,400)
    assert.ok(Date.now()<lease.expiresAt)
    t.diagnostic('持有者续租成功后断网，读取失败即转只读，另一窗口在租约内不能接管。')
    await delay(Math.max(0,lease.expiresAt+350-Date.now()))
    const grace=await control(b)
    assert.equal(grace.status,400)
    const waited=Date.now()-lease.expiresAt
    assert.ok(waited<3000,'错过宽限窗口')
    await delay(Math.max(0,lease.expiresAt+3200-Date.now()))
    const second=await control(b)
    assert.equal(second.status,200)
    assert.ok(second.generation>granted.generation)
    sameProcess()
    await type(b,'beta7',3)
    t.diagnostic('到期后 '+waited+' 毫秒仍在宽限期，拒绝接管。到期 3.2 秒后新页面取得下一世代控制权，原进程接受追问。')
    const previous=a.seen.screen
    const before=a.seen.keys
    await a.context.setOffline(false)
    await until(()=>a.seen.screen>previous,6500,'失联页面恢复后没有继续取帧')
    await see(a,'#frames',/序号 [1-9]/)
    await observer(a)
    assert.equal(a.seen.keys,before)
    assert.equal((await control(a)).status,400)
    await a.page.reload({waitUntil:'domcontentloaded'})
    await a.page.addStyleTag({content:a.css})
    await see(a,'#connection','实时')
    await tab(a)
    await observer(a)
    assert.equal(a.seen.keys,before)
    await capture(a,'04-reconnected')
    sameProcess()
    t.diagnostic('原页面联网后继续取帧，接管遭拒。整页刷新恢复观察模式，未重发按键。')
    assert.equal((await control(b,'release')).status,200)
    await observer(b)
    const third=await control(a)
    assert.equal(third.status,200)
    assert.ok(third.generation>second.generation)
    await type(a,'gamma9',4)
    assert.equal((await control(a,'release')).status,200)
    await Promise.all(pages.map(observer))
    sameProcess()
    assert.deepEqual(requests.slice(1),['alpha5','beta7','gamma9'])
    assert.equal(api.messages(id).length,0)
    await afterRelease(a.page,record)
    await see(a,'#identity','已答复')
    assert.deepEqual(pages.flatMap(v=>v.seen.controlReports),[])
    await a.page.click('#info [data-do=close]')
    await a.page.click('#submit')
    await until(()=>record().status==='completed'&&!record().pid,5500,'保存并结束失败')
    await Promise.all(pages.map(async view=>{
      await see(view,'#frames','历史画面')
      await view.page.locator('#snapshot').waitFor()
      assert.ok(await view.page.isDisabled('#terminalTake'))
      assert.ok(await view.page.isDisabled('#take'))
    }))
    const snapshot=api.readTerminalSnapshot(id)
    assert.ok(snapshot.seq>0)
    assert.equal(snapshot.generation,generation??0)
    await capture(a,'05-saved')
    assert.equal(pid(),initialPid)
    assert.equal(requests.length,4)
    assert.deepEqual(errors,[])
    t.diagnostic('归还后原窗口可重新接管。1 次 CLI 启动，4 次独立答复，输入无重复。双页保存结束后只显示历史快照并禁用接管。')
  }catch(err){
    if(folder)for(const view of pages)await capture(view,'error-'+view.name)
    t.diagnostic('末项活动 '+record().activity.at(-1))
    t.diagnostic('状态 '+record().status+' · 答复 '+record().reply+' · 合成请求数 '+requests.length+' · 页面错误 '+JSON.stringify(errors))
    for(const view of pages)t.diagnostic(view.name+' '+JSON.stringify(view.seen)+' · '+await view.page.locator('#frames').textContent({timeout:500}).catch(()=>'-'))
    throw err
  }
})
