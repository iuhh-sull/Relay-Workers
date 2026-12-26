// Standalone offline test. Bundle the real import handler, intercept both
// submissions in the page and return only a constant status from Chromium.
import test from 'node:test'
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {pathToFileURL} from 'node:url'
import {build} from 'esbuild'

const source=String.raw`
 import {post} from './frontend/components/protocol.ts'
 import {setLocale} from './frontend/components/i18n.ts'
 const sample='synthetic-preview-only',prefix='<b>fixture</b> token=',file='test<&>.txt'
 const line={line:17,text:prefix+sample,spans:[[prefix.length,prefix.length+sample.length]]}
 const items=[
  {file,reason:'credentials',protectable:true,lines:[line]},
  {file:'second.txt',reason:'identity',lines:[]},
  {file:'binary.bin',reason:'credentials',unavailable:true,lines:[]}
 ]
 const input={action:'local_workspace',operation_id:'fixture-operation'}
 let stage='start'
 const check=(ok,label)=>{stage=label;if(!ok)throw Error()}
 const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b)
 async function run(lang,scenario){
  setLocale(lang)
  const tr=(zh,en)=>lang==='zh'?zh:en
  const minimum=['apply','disabled','once','remember'].includes(scenario)?2:scenario==='unchanged'?1:0
  const batch=scenario.startsWith('batch-')
  // Four eligible matches in the first forty. Two more require Show more.
  const matches=batch?[...items,...Array.from({length:39},(_,i)=>({
   ...items[0],file:'file-'+i+'.txt',protectable:i<3||i>=37
  }))]:items
  const review={proof:'synthetic-proof',expires:4102444800000,items:matches,
   minimum:scenario==='batch-required'?matches.length:minimum}
  if(scenario!=='apply')review.rememberable=scenario!=='disabled'
  const requests=[]
  window.fetch=async(url,options)=>{
   check(url==='./action'&&options.method==='POST','route')
   requests.push(JSON.parse(options.body))
   return {ok:true,json:async()=>requests.length===1?{copy_review:review}:{ok:true}}
  }
  const controller=new AbortController()
  const opened=new Promise(resolve=>{
   const observer=new MutationObserver(()=>{
    if(document.querySelector('dialog.copyReview[open]')){
     observer.disconnect()
     resolve()
    }
   })
   observer.observe(document.body,{childList:true})
  })
  const result=post('action',input,undefined,controller.signal).catch(error=>({error:error.message}))
  await opened
  const dlg=document.querySelector('dialog.copyReview[open]')
  check(dlg?.getAttribute('aria-label')===tr('导入前核对','Review before import'),'dialog')
  const section=dlg.querySelector('section')
  const [first,second,third]=section.querySelectorAll('article')
  const pre=first.querySelector('pre[data-user-content]')
  check(first.querySelector('code').textContent===file&&first.textContent.includes(tr('疑似凭据','Possible credential')),'file and reason')
  check(pre.textContent==='17  '+line.text&&pre.querySelector('mark')?.textContent===sample&&!dlg.querySelector('b'),'highlight')
  check(![...dlg.querySelectorAll('*')].some(n=>[...n.attributes].some(a=>a.value.includes(sample))),'no attribute copy')
  const [plain,mask]=first.querySelectorAll('input')
  const remember=dlg.querySelector(':scope > label > input[type=checkbox]')
  const visible=()=>!!remember?.getClientRects().length
  check(!!remember===!!review.rememberable&&!visible()&&!remember?.checked,'optional memory starts hidden')
  const other=second.querySelector('input'),disabled=third.querySelector('input')
  const apply=dlg.querySelector('button.primary')
  const button=text=>[...dlg.querySelectorAll('button')].find(b=>b.textContent===text)
  const skip=button(tr('全部跳过','Skip all'))
  check(!plain.checked&&!mask.checked&&!other.checked&&apply.disabled===!!review.minimum,'initial choices')
  check(second.querySelectorAll('input').length===1&&third.querySelectorAll('input').length===1&&disabled.disabled&&
   !third.querySelector('pre')&&third.textContent.includes(tr('本次跳过','Skipped')),'unavailable')
  disabled.click()
  check(!disabled.checked,'disabled selection')
  const batchButton=n=>button(tr('脱敏带入本页可处理项（'+n+'）','Mask eligible files on this page ('+n+')'))
  if(batch){
   const rows=()=>[...section.querySelectorAll('article')]
   const [keep,keepMask]=rows()[3].querySelectorAll('input')
   check(rows().length===40&&batchButton(4)?.getClientRects().length,'batch count on first page')
   keep.click()
   check(batchButton(3)?.getClientRects().length,'batch excludes unchanged')
   mask.click()
   if(scenario==='batch-more')remember.click()
   const select=batchButton(2)
   check(select?.getClientRects().length,'batch excludes selected masks')
   select.click()
   const status=()=>dlg.querySelector('[role=status]').textContent
   check(keep.checked&&!keepMask.checked&&mask.checked&&!other.checked&&!disabled.checked&&
    rows().slice(4,6).every(row=>row.querySelectorAll('input')[1].checked)&&
    status().includes(tr('脱敏带入 3','Masked 3')),'mixed batch preserves choices')
   check(dlg.open&&requests.length===1&&!select.getClientRects().length&&
    remember.checked===(scenario==='batch-more'),'batch does not submit or change consent')
   if(scenario==='batch-required'){
    check(!skip&&apply.disabled,'required files remain mandatory')
    apply.click()
    check(dlg.open&&requests.length===1,'batch cannot bypass required review')
    button(tr('返回调整选择','Back to selection')).click()
   }else if(scenario==='batch-cancel'){
    skip.click()
    check(!dlg.querySelector('input:checked')&&batchButton(4)?.getClientRects().length,'batch reset')
    batchButton(4).click()
    button(tr('取消导入','Cancel import')).click()
   }else{
    if(scenario==='batch-more'){
     button(tr('查看更多命中','Show more matches')).click()
     check(rows().length===42&&rows().slice(40).every(row=>!row.querySelector(':checked'))&&
      batchButton(2)?.getClientRects().length,'new matches require another choice')
     batchButton(2).click()
     check(status().includes(tr('脱敏带入 5','Masked 5'))&&remember.checked,'batch after show more')
    }
    apply.click()
   }
   const response=await result
   check(!dlg.isConnected&&!section.childNodes.length&&!document.body.innerHTML.includes(sample),'batch cleanup')
   if(scenario==='batch-cancel'||scenario==='batch-required'){
    check(requests.length===1&&response.error===tr('已取消导入','Import cancelled'),'cancel batch')
   }else{
    const more=scenario==='batch-more'
    const choice={proof:review.proof,expires:review.expires,include:[3],...(more?{remember:true}:{}),
     protect:more?[0,4,5,40,41]:[0,4,5],unavailable:[2]}
    check(response.ok&&equal(requests,[input,{...input,copy_choice:choice}]),'batch index-only submission')
   }
   return
  }
  check(!batchButton(1)?.getClientRects().length,'no batch for one eligible file')
  mask.click()
  check(mask.checked&&!plain.checked&&dlg.querySelector('[role=status]').textContent.includes(tr('脱敏带入 1','Masked 1')),'mask count')
  if(remember){
   check(visible()&&!remember.checked&&remember.parentElement.textContent.includes(
    tr('复用这些脱敏副本','reuse these masked copies')),'localized memory opt in')
   remember.click()
   check(remember.checked,'memory checked')
  }else check(!dlg.querySelector(':scope > label > input'),'no memory without permission')
  plain.click()
  check(plain.checked&&!mask.checked&&!visible()&&!remember?.checked,'plain clears memory')
  mask.click()
  check(mask.checked&&!plain.checked&&!remember?.checked,'mask does not restore consent')
  if(remember&&scenario!=='once'){
   remember.click()
   check(remember.checked,'explicit memory opt in')
  }
  if(minimum===2){
   check(!skip&&apply.disabled,'minimum enforced')
   apply.click()
   check(dlg.open&&requests.length===1,'blocked submit')
  }
  if(scenario==='unchanged'){
   plain.click()
   check(!visible()&&!remember.checked,'unmasked cannot remember')
  }else{
   other.click()
   if(remember)check(visible()&&remember.checked===(scenario!=='once'),'second choice preserves opt in')
  }
  check(!apply.disabled,'minimum reached')
  if(scenario==='skip'){
   skip.click()
   check(!dlg.querySelector('input:checked')&&!apply.disabled&&!visible(),'skip resets choices and memory')
   apply.click()
  }else if(scenario==='cancel')button(tr('取消导入','Cancel import')).click()
  else if(scenario==='abort')controller.abort()
  else apply.click()
  const response=await result
  check(!dlg.isConnected&&!section.childNodes.length&&!document.querySelector('dialog')&&
   !document.body.innerHTML.includes(sample),'DOM cleanup')
  check(equal(requests[0],input),'initial payload')
  if(scenario==='cancel'||scenario==='abort'){
   check(requests.length===1&&response.error===tr('已取消导入','Import cancelled'),'cancel without submit')
   return
  }
  const expected={proof:review.proof,expires:review.expires,include:minimum===2?[1]:minimum===1?[0]:[],
   ...(scenario==='remember'?{remember:true}:{}),...(minimum===2?{protect:[0]}:{}),unavailable:[2]}
  check(response.ok&&requests.length===2&&equal(requests[1],{...input,copy_choice:expected}),'index-only submission')
 }
 async function main(){
  const scenarios=['apply','disabled','once','remember','unchanged','skip','cancel','abort',
   'batch-select','batch-more','batch-cancel','batch-required']
  for(const lang of ['zh','en'])for(const scenario of scenarios)await run(lang,scenario)
  return 'review-browser-ok'
 }
 main().then(result=>console.info(result),()=>console.info('review-browser-failed: '+stage))
`

// --dump-dom can finish before a modal's close event. Wait for the page's
// final status through a private process pipe. Never print the Chromium log.
async function runBrowser(browser,dir,page){
 const child=spawn(browser,['--headless','--disable-background-networking','--no-first-run',
  '--no-default-browser-check','--disable-sync','--host-resolver-rules=MAP * ~NOTFOUND',
  '--user-data-dir='+path.join(dir,'profile'),'--enable-logging=stderr',pathToFileURL(page).href],
  {windowsHide:true,stdio:['ignore','ignore','pipe']})
 const closed=once(child,'close')
 const timer=setTimeout(()=>child.kill(),10000)
 try{
  let tail=''
  for await(const chunk of child.stderr.setEncoding('utf8')){
   tail+=chunk
   const status=tail.match(/review-browser-(ok|failed: [a-zA-Z -]+)/)
   if(status){
    assert.equal(status[1],'ok')
    return
   }
   tail=tail.slice(-80)
  }
  throw Error('Review did not complete')
 }finally{
  child.kill()
  await closed
  clearTimeout(timer)
 }
}

test('local review in both locales remembers only opted-in masked selections and clears sensitive lines',async t=>{
 const browser=process.env.RELAY_TEST_BROWSER||[
  path.join(process.env.ProgramFiles||'','Google/Chrome/Application/chrome.exe'),
  path.join(process.env['ProgramFiles(x86)']||'','Microsoft/Edge/Application/msedge.exe'),
  '/usr/bin/chromium','/usr/bin/google-chrome'
 ].find(p=>fs.existsSync(p))
 assert.ok(browser,'Set RELAY_TEST_BROWSER to a Chromium executable')
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'relay-review-'))
 t.after(()=>fs.rmSync(dir,{force:true,recursive:true,maxRetries:8,retryDelay:200}))
 await build({stdin:{resolveDir:process.cwd(),contents:source},bundle:true,platform:'browser',outfile:path.join(dir,'test.js')})
 const page=path.join(dir,'index.html')
 fs.writeFileSync(page,'<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'self\';"><main>pending</main><script src="test.js"></script>')
 await runBrowser(browser,dir,page)
})
