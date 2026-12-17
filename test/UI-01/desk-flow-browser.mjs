import test from 'node:test'
import assert from 'node:assert/strict'
import {setTimeout as delay} from 'node:timers/promises'
import {ptyFixture,until} from './pty-fixture.mjs'
test('四个主视图、任务设置、同源 WebSocket 实际接管，空闲时不轮询 screen',{timeout:35000},async t=>{
 const f=await ptyFixture(t)
 const {page,seen}=await f.open('工作台')
 const issues=[]
 page.on('console',msg=>{if(msg.type()==='error')issues.push(msg.text().replace(/(http|ws):\/\/\S+/g,'[local]'))})
 try{
  assert.deepEqual(await page.locator('#tabs button').allTextContents(),['对话','变更与测试','终端','运行与恢复'])
  assert.ok(await page.locator('#taskDrawer').isHidden())
  await page.click('#taskSettings')
  await page.click('#taskOptions [data-arg=config]')
  assert.ok(await page.locator('#taskDrawer').isHidden())
  await page.getByText('本次任务配置',{exact:true}).waitFor()
  await page.click('#tabs [data-arg=chat]')
  await page.click('#content [data-do=confirm]')
  await page.click('#submit')
  await until(()=>f.record().status==='answered')
  await page.click('#tabs [data-arg=terminal]')
  await page.locator('#frames').filter({hasText:/序号 [1-9]/}).waitFor({timeout:3800})
  await page.click('#terminalTake')
  await page.locator('#owner').filter({hasText:'已接管'}).waitFor({timeout:2500})
  await delay(500)
  const before=seen.keys
  await page.keyboard.press('Control+Shift+f')
  await page.locator('#termQuery').fill('REPLY_NO_1')
  await page.locator('#termMatch').filter({hasText:'已定位'}).waitFor({timeout:3000})
  await page.keyboard.press('Enter')
  await page.keyboard.press('Shift+Enter')
  await page.locator('#termQuery').fill('missing [example].*')
  assert.equal(await page.innerText('#termMatch'),'未找到')
  await page.keyboard.press('Escape')
  assert.ok(await page.locator('#termQuery').isHidden())
  assert.equal(await page.inputValue('#termQuery'),'')
  await delay(350)
  assert.equal(seen.keys,before)
  assert.equal(seen.httpScreens,0)
  assert.equal(seen.sockets,1)
  assert.deepEqual(f.errors,[])
  assert.deepEqual(issues,[])
 }finally{
  t.diagnostic(JSON.stringify({status:f.record().status,seen,issues,errors:f.errors,frames:await page.locator('#frames').innerText(),owner:await page.locator('#owner').innerText(),notice:await page.locator('#notice').textContent()}))
 }
})

test('表单内核对、真实写入、Markdown 与双栏预览、下载原补丁并在临时项目核验',{timeout:45000},async t=>{
 const {randomUUID,createHash}=await import('node:crypto')
 const {readFileSync,writeFileSync,mkdirSync}=await import('node:fs')
 const path=await import('node:path')
 const {execFileSync}=await import('node:child_process')
 const text=['# 完成记录','','| 文件 | 状态 |','| --- | --- |','| demo.py | 已更新 |','',
  '```python','print(42)','```','','[文档](https://read.example.org/guide)',
  '![图例](https://read.example.org/image.png)','<img src="https://read.example.org/raw.png">','<button data-do="new">来自模型的按钮</button>'].join('\n')
 const result='print(42)\n# <img src="https://read.example.org/patch.png">\n'
 const f=await ptyFixture(t,false,(turn,answer)=>turn===1?answer('',{type:'custom_tool_call',
   id:'ctc_'+randomUUID(),call_id:'call_'+randomUUID(),status:'completed',namespace:'functions',name:'exec',
   input:'text(await tools.mcp__box__write_file('+JSON.stringify({path:'demo.py',text:result})+'))'}):answer(text))
 const {page,context}=await f.open('新建')
 const issues=[]
 await context.grantPermissions(['clipboard-read','clipboard-write'])
 page.on('console',msg=>{if(msg.type()==='error')issues.push(msg.text().slice(0,120))})
 await page.click('.bar [data-do=new]')
 await page.fill('#fields [name=task]','更新 demo.py 并说明变更内容')
 await page.selectOption('#fields [name=access]','write')
 await page.setInputFiles('#inputCopies',{name:'demo.py',mimeType:'text/plain',buffer:Buffer.from('print(1)\n')})
 await page.locator('[data-copy]').first().waitFor()
 await page.check('#fields [name=inline_preview]')
 const created=page.waitForResponse(r=>r.url()===f.base+'new')
 await page.click('#submit')
 const {id}=await (await created).json()
 f.track(id)
 await page.getByRole('heading',{name:'核对并启动'}).waitFor()
 assert.match(await page.innerText('#fields'),/demo\.py/)
 assert.equal(f.requests.length,0)
 await page.click('#submit')
 await page.waitForURL('**/#'+id)
 try{
  await until(()=>f.record().status==='answered',12500)
  assert.equal(f.requests.length,2)
  assert.equal(readFileSync(path.join(f.work,'demo.py'),'utf8'),result)
  // Live CLI sessions open on the native terminal. Markdown and copy
  // controls remain in the conversation tab.
  await page.click('#tabs [data-arg=chat]')
  await page.waitForSelector('.markdown table')
  await page.waitForSelector('.markdown .hljs .hljs-number')
  assert.equal(await page.locator('.markdown :is(a,img,script,iframe,button:not([data-do=copyBlock]))').count(),0)
  await page.locator('.markdown .codeBlock button').first().click()
  assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),'print(42)')
  await page.click('#tabs [data-arg=changes]')
  await page.locator('.patchView .d2h-ins .d2h-code-line-ctn').filter({hasText:'print(42)'}).waitFor()
  assert.doesNotMatch(await page.innerText('.patchView .d2h-file-header'),/Viewed|CHANGED/)
  await page.click('[data-do=diffLayout][data-arg=side-by-side]')
  await page.waitForSelector('.patchView .d2h-code-side-linenumber')
  assert.equal(await page.locator('.patchView :is(img,script,iframe,a)').count(),0)
  const project=path.join(path.dirname(f.work),'original')
  mkdirSync(project)
  writeFileSync(path.join(project,'demo.py'),'print(1)\n')
  const download=page.waitForEvent('download')
  await page.click('[data-do=downloadPatch]')
  const local=path.join(project,'changes.patch')
  await (await download).saveAs(local)
  assert.equal(createHash('sha256').update(readFileSync(local)).digest('hex'),f.record().result.patch_sha256)
  for(const arg of ['check','apply']){
   await page.click('[data-do=copyApply][data-arg='+arg+']')
   const command=await page.evaluate(()=>navigator.clipboard.readText())
   assert.equal(command,arg==='check'?'git apply --check -- changes.patch':'git apply -- changes.patch')
   execFileSync('git',command.split(' ').slice(1),{cwd:project})
   assert.equal(readFileSync(path.join(project,'demo.py'),'utf8'),arg==='check'?'print(1)\n':result)
  }
  assert.deepEqual(f.errors,[])
  assert.deepEqual(issues,[])
 }finally{
  t.diagnostic(JSON.stringify({status:f.record().status,requests:f.requests.length,errors:f.errors,issues,
    message:await page.locator('#notice').innerText()}))
 }
})
