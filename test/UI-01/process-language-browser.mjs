import test from 'node:test'
import assert from 'node:assert/strict'
import {ptyFixture,until} from './pty-fixture.mjs'

test('中英文任务设置、许可与恢复，在窄屏中保持可读',{timeout:60000},async t=>{
 const f=await ptyFixture(t,false)
 const {page}=await f.open('任务设置语言')
 const click=s=>page.locator(s).click()
 const open=async action=>{
  await click('#taskSettings')
  await click('#taskOptions [data-do='+action+']')
  await page.waitForSelector('#modal[open]')
 }
 const dismiss=async()=>{
  await click('#form [data-do=dismiss]')
  await page.locator('#modal').waitFor({state:'hidden'})
 }
 const scan=async(name,scope='#modal')=>{
  await page.evaluate(()=>document.fonts.ready)
  const result=await page.evaluate(sel=>{
   const nodes=[...document.querySelectorAll(sel)]
   const texts=[]
   const wide=[]
   const stray=[]
   for(const root of nodes){
    if(root.id==='modal')for(const d of root.querySelectorAll('details'))d.open=true
    for(const el of [root,...root.querySelectorAll('*')]){
     if(!el.getClientRects().length||el.closest('pre,code,[data-user-content],textarea,.markdown,.copyBlock'))continue
     const a=[...el.childNodes].filter(n=>n.nodeType===Node.TEXT_NODE).map(n=>n.data.trim()).filter(Boolean)
     a.push(...['aria-label','placeholder','title'].map(attr=>el.getAttribute(attr)).filter(Boolean))
     for(const s of a)if(/[\u3400-\u9FFF]/.test(s))texts.push(s.slice(0,110))
     if(el.clientWidth&&el.scrollWidth>el.clientWidth+2&&el.tagName!=='INPUT')wide.push([el.id||el.className||el.tagName,el.clientWidth,el.scrollWidth])
     if(el.getBoundingClientRect().right>innerWidth+1)stray.push(el.id||el.className||el.tagName)
    }
   }
   return {texts:[...new Set(texts)],wide,stray}
  },scope)
  if(process.env.RELAY_UI_EVIDENCE)await page.screenshot({path:'development/tests/process-settings/'+name+'.png'})
  const lang=await page.locator('html').getAttribute('lang')
  if(lang==='en')assert.deepEqual(result.texts,[],name+' mixed interface text')
  else assert.ok(result.texts.length>0,name+' has Chinese controls')
  assert.deepEqual(result.wide,[],name+' overflowing content')
  assert.deepEqual(result.stray,[],name+' controls outside viewport')
 }
 const task='#identity,#tabs,#banner,#content,#composer'
 for(const [width,height] of [[320,700],[390,844],[1280,850]]){
  await page.setViewportSize({width,height})
  for(const lang of ['zh','en']){
   await page.selectOption('#language',lang)
   await scan(lang+'-draft-'+width,task)
   await open('taskTools')
   assert.equal(await page.innerText('#dialogTitle'),lang==='zh'?'本次工具':'Task tools')
   await scan(lang+'-tools-'+width)
   await dismiss()
  }
 }
 await page.setViewportSize({width:320,height:700})
 await scan('draft','#identity,#tabs,#banner,#content,#composer')
 await open('processSettings')
 await scan('settings')
 await click('#addTaskSkill')
 await page.fill('#taskSkills textarea','Invalid document')
 const invalid=page.waitForResponse(r=>r.url().endsWith('/action')&&r.status()===400)
 await click('#submit')
 await invalid
 await page.waitForSelector('#formError:not(:empty)')
 assert.deepEqual(f.errors.shift(),['action',400])
 await scan('invalid-settings')
 await dismiss()
 await open('taskTools')
 await page.locator('select[name=web_search]').selectOption('true')
 await scan('tools')
 assert.match(await page.innerText('#toolDelta'),/web search.*→/i)
 await dismiss()
 await click('#content [data-do=confirm]')
 await scan('confirm')
 assert.match(await page.innerText('#fields'),/统计合成数字 2 和 3/)
 await click('#submit')
 await until(()=>f.record().status==='answered',15000)
 await click('#tabs [data-arg=chat]')
 await scan('answered','#identity,#tabs,#banner,#content,#composer')
 await open('processSettings')
 await scan('live-settings')
 await page.fill('#fields input[name=timeout]','101')
 await click('#submit')
 await until(()=>f.record().status==='sleeping',9000)
 await page.locator('#identity').filter({hasText:/sleep/i}).waitFor()
 await scan('sleeping','#identity,#tabs,#banner,#content,#composer')
 await click('#tabs [data-arg=recovery]')
 await scan('recovery','#identity,#tabs,#banner,#content,#composer')
 await open('taskTools')
 await scan('sleep-tools')
 await dismiss()
 await page.selectOption('#language','zh')
 await scan('zh-recovery',task)
 assert.deepEqual(f.errors,[])
})
