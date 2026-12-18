import test from 'node:test'
import assert from 'node:assert/strict'
import {setTimeout as delay} from 'node:timers/promises'
import {mkdirSync} from 'node:fs'
import {ptyFixture,until} from './pty-fixture.mjs'

test('原生 CLI 首屏、快捷键、主题、单任务视图和隔离 SKILL.md 全链路',{timeout:60000},async t=>{
  const bodies=[]
  const f=await ptyFixture(t,false,(n,answer,body)=>{
    bodies.push(JSON.stringify(body.input))
    return answer('REPLY_NO_'+n)
  })
  const skill='---\nname: demo-task-skill\ndescription: Does arithmetic on local numbers.\n---\nUse local arithmetic procedure 4282.\n'
  const fixture=f.record()
  fixture.context.instructionProfile=f.api.selectProfile({schema:'relay-instructions/1',
    agents:{enabled:true,text:'Only calculate local test inputs.'},
    skills:[{enabled:true,text:skill},{enabled:false,text:skill.replace('demo-task-skill','disabled-task-skill')}]},3)
  f.api.persist(fixture)
  const {page,seen,css}=await f.open('原生终端')
  const click=selector=>page.locator(selector).click()
  const rows=page.locator('#xterm .xterm-rows')
  const view=text=>rows.filter({hasText:text}).waitFor()
  const terminal=page.locator('#xterm textarea')
  const enter=()=>terminal.press('Enter')
  const type=text=>terminal.pressSequentially(text,{delay:95})
  const snap=async name=>{
    if(!process.env.RELAY_NATIVE_EVIDENCE)return
    const dir='development/screenshots/native-console'
    mkdirSync(dir,{recursive:true})
    await page.screenshot({path:dir+'/'+name+'.png',animations:'disabled'})
  }
  try{
    assert.ok(await page.isVisible('#content [data-do=confirm]'))
    assert.ok(!await page.isVisible('#console'))
    await click('#content [data-do=confirm]')
    await click('#submit')
    await until(()=>f.record().status==='answered',14000)
    await click('#tabs [data-arg=terminal]')
    await page.locator('#tabs [data-arg=terminal].chosen').waitFor()
    await view('REPLY_NO_1')
    const pid=f.pid()
    assert.equal(seen.keys,0)
    assert.equal(seen.sockets,1)
    assert.ok(await page.isVisible('#message'))
    assert.match(await page.innerText('#owner'),/只读观察/)
    assert.match(bodies[0],/Only calculate local test inputs/)
    assert.ok(bodies[0].includes('Available skills: demo-task-skill'))
    assert.ok(!bodies[0].includes('disabled-task-skill'))
    assert.ok(!bodies[0].includes('Use local arithmetic procedure 4282'))
    await click('#cliTools > button[popovertarget=cliHelp]')
    assert.match(await page.innerText('#cliHelp'),/\/model[\s\S]*\/skills/)
    await snap('01-shortcuts')
    await page.keyboard.press('Escape')
    assert.equal(seen.keys,0)
    await click('#terminalTake')
    await page.locator('#owner').filter({hasText:'已接管'}).waitFor()
    assert.ok(!await page.isVisible('#message'))
    await delay(1500)
    await click('#console [data-do=full]')
    await delay(1100)
    await type('/')
    await view('choose what model and reasoning effort to use')
    await snap('02-slash')
    await type('model')
    await view('› /model')
    await enter()
    await view('Select Model and Effort')
    await snap('03-model')
    await terminal.press('Escape')
    await view('Ask Codex to do anything')
    assert.ok(await page.locator('body').evaluate(el=>el.classList.contains('full')))
    await click('#console [data-do=full]')
    await delay(1300)
    await type('/skills')
    await view('use skills to improve')
    await enter()
    await view('List skills')
    await enter()
    await view('Does arithmetic on local numbers.')
    await snap('04-skills')
    assert.doesNotMatch(await rows.innerText(),/disabled-task-skill/)
    await type('demo-task')
    await view('demo-task-skill')
    await enter()
    await view('$demo-task-skill')
    await type(' addition')
    await view('addition')
    assert.equal(f.requests.length,1)
    const element=await terminal.elementHandle()
    const colors=()=>page.locator('#xterm').evaluate(el=>[el,el.querySelector('.xterm-scrollable-element')]
      .map(node=>getComputedStyle(node).backgroundColor))
    await page.emulateMedia({colorScheme:'dark'})
    await page.waitForFunction(()=>getComputedStyle(document.querySelector('#xterm .xterm-scrollable-element')).backgroundColor==='rgb(0, 0, 0)')
    assert.deepEqual(await colors(),['rgb(0, 0, 0)','rgb(0, 0, 0)'])
    await snap('05-dark')
    await click('#themeMode')
    assert.deepEqual(await colors(),['rgb(255, 255, 255)','rgb(255, 255, 255)'])
    await click('#tabs [data-arg=chat]')
    await page.fill('#message','保留工作台草稿')
    await click('#tabs [data-arg=terminal]')
    assert.ok(await terminal.evaluate((el,previous)=>el===previous,element))
    assert.equal(await page.inputValue('#message'),'保留工作台草稿')
    await view('addition')
    await enter()
    await until(()=>f.record().reply===2,9500)
    assert.ok(bodies[1].includes('Use local arithmetic procedure 4282'))
    assert.doesNotMatch(bodies[1],/disabled-task-skill/)
    assert.equal(f.requests.length,2)
    assert.equal(f.pid(),pid)
    assert.equal(seen.sockets,1)
    await click('#terminalTake')
    await click('#tabs [data-arg=chat]')
    await page.reload()
    await page.addStyleTag({content:css})
    await page.locator('#tabs [data-arg=chat].chosen').waitFor()
    assert.ok(!await page.isVisible('#console'))
    assert.deepEqual(f.errors,[])
  }catch(error){
    await snap('error')
    t.diagnostic(JSON.stringify({status:f.record().status,activity:f.record().activity.slice(-3),seen,errors:f.errors}))
    t.diagnostic((await rows.innerText({timeout:400}).catch(()=>'' )).slice(-680))
    throw error
  }
})

test('运行中超过 512 帧后新窗口仍显示完整 CLI，接管、全屏、字号变化后能直接输入',{timeout:48000},async t=>{
  const gate=Promise.withResolvers()
  const f=await ptyFixture(t,false,async(n,answer)=>{
    await gate.promise
    return answer('REPLY_NO_'+n)
  })
  const first=await f.open('first')
  let sequence=0
  first.page.on('websocket',ws=>ws.on('framereceived',({payload})=>{
    const data=JSON.parse(payload)
    if(data.op==='screen')sequence=data.n
  }))
  await first.page.click('#content [data-do=confirm]')
  await first.page.click('#submit')
  await until(()=>f.requests.length===1)
  await first.page.click('#tabs [data-arg=terminal]')
  // At this point the initial paint has fallen out of the rolling PTY buffer.
  // Replaying only the retained spinner diffs leaves a black screen with digits.
  await until(()=>sequence>528,27000,'未收到足够的 CLI 画面')
  const {page,seen}=await f.open('late')
  await page.click('#tabs [data-arg=terminal]')
  const rows=page.locator('#xterm .xterm-rows')
  const visible=text=>rows.filter({hasText:text}).waitFor({timeout:1700})
  const snap=async name=>{
    const host=page.locator('#xterm')
    const measurements=await host.evaluate(el=>{
      const screen=el.querySelector('.xterm-screen')
      const host=el.getBoundingClientRect(),rect=screen.getBoundingClientRect()
      return {width:Math.round(host.width),height:Math.round(host.height),rows:screen.querySelector('.xterm-rows').childElementCount,
        bottom:Math.round(host.bottom-rect.bottom),characters:screen.innerText.trim().length}
    })
    t.diagnostic(name+' '+JSON.stringify(measurements))
    if(process.env.RELAY_NATIVE_EVIDENCE){
      const dir='development/screenshots/native-console'
      mkdirSync(dir,{recursive:true})
      await host.screenshot({path:dir+'/'+name+'.png'})
    }
    return measurements
  }
  try{
    await page.locator('#frames').filter({hasText:/序号 \d+/}).waitFor()
    const late=await snap('late-view')
    assert.ok(late.characters>200)
    await visible('统计合成数字')
    await visible('Ask Codex')
    assert.doesNotMatch(await page.innerText('#frames'),/缺帧/)
    assert.equal(seen.keys,0)
    await page.click('#terminalTake')
    await page.locator('#owner').filter({hasText:'已接管'}).waitFor()
    const echo=async text=>{
      const start=Date.now()
      assert.equal(await page.locator('#xterm textarea').evaluate(el=>document.activeElement===el),true)
      await page.keyboard.insertText(text)
      await visible(text)
      t.diagnostic('输入 '+text+' 显示耗时 '+(Date.now()-start)+' ms')
    }
    await echo('中文测试')
    await page.click('#console [data-do=full]')
    await echo('fullscreen7')
    await page.click('#console [data-do=larger]')
    await echo('zoom9')
    await visible('中文测试fullscreen7zoom9')
    const full=await snap('running-input')
    assert.ok(full.rows>late.rows)
    assert.ok(full.bottom>=0&&full.bottom<20)
    assert.equal(f.requests.length,1)
    assert.equal(first.seen.keys,0)
    assert.equal(f.record().status,'running')
    gate.resolve()
    await until(()=>f.record().status==='answered')
    await visible('REPLY_NO_1')
    await visible('中文测试fullscreen7zoom9')
    assert.deepEqual(f.errors,[])
  }catch(error){
    await snap('running-error').catch(()=>{})
    t.diagnostic((await rows.innerText({timeout:400}).catch(()=>'')).slice(-640))
    t.diagnostic(JSON.stringify({sequence,seen,errors:f.errors}))
    throw error
  }finally{gate.resolve()}
})
