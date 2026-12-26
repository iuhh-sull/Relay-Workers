// Standalone offline Chrome test. The real Changes pane, collection flow and
// JSON client run against synthetic receipts in a disposable file:// page.
import test from 'node:test'
import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {pathToFileURL} from 'node:url'
import {build} from 'esbuild'

const source=String.raw`
 import {collectionFlow} from './frontend/components/collection.ts'
 import {pane} from './frontend/components/view.ts'
 import {localize,setLocale} from './frontend/components/i18n.ts'
 const root=document.querySelector('main'),modal=document.querySelector('dialog')
 const fields=modal.querySelector('#fields')
 const find=selector=>fields.querySelector(selector)
 const check=(ok,reason)=>{if(!ok)throw Error(reason)}
 const rejects=async fn=>{let failed=false;try{await fn()}catch{failed=true}check(failed,'expected rejection')}
 async function run(lang){
  setLocale(lang)
  const tr=(zh,en)=>lang==='zh'?zh:en
  const bundle='demo',job_id=crypto.randomUUID(),batch=crypto.randomUUID()
  let policy={mode:'review',bundle,writable:true,version:4,workspace_version:7,can_stream:true}
  let detail,save,refreshes=0,invalid=false
  const requests=[]
  let undoResult={restored:['sample.js'],already:[],skipped:[]}
  const flow=collectionFlow({
   dialog(title,html,caption,submit){
    fields.innerHTML=localize(html)
    save=submit
    if(!modal.open)modal.showModal()
   },
   current:()=>detail,guard:d=>check(d.job_id===job_id,'current job'),
   refresh:()=>refreshes++,warn:()=>{throw Error('unexpected warning')}
  })
  const dismiss=()=>{modal.close();fields.replaceChildren();save=undefined}
  window.fetch=async(url,options)=>{
   const q=JSON.parse(options.body)
   check(url==='./action'&&options.method==='POST'&&q.action==='local_collection','collection request')
   requests.push(q)
   const ok=data=>({ok:true,json:async()=>data})
   if(q.op==='get')return ok(policy)
   if(q.op==='set'){
    const next={...policy,mode:q.mode,delete_files:q.delete_files,after_command:q.after_command,delete_after_command:q.delete_after_command,version:policy.version+1}
    if(invalid)return ok({...next,after_command:!q.after_command})
    policy=next
    return ok(next)
   }
   if(q.op==='inspect')return ok({...detail.collection,job_id,reply:0,offset:0,items:[],has_more:false,
    undo:{batch,files:[...undoResult.restored,...undoResult.already,...undoResult.skipped],bytes:9,additions:1,unconfirmed:1,batches:1,stored_bytes:128}})
   if(q.op==='undo'&&q.keep_local)return ok({kept:q.keep_local.map(x=>x.file),skipped:['backup.md']})
   if(q.op==='undo')return ok({job_id,batch,...undoResult})
   throw Error('unexpected operation')
  }
  const render=(status='answered',recovery_only=false)=>{
   detail={job_id,status,event:8,bundle,reply:0,manifest:status==='answered'?'a'.repeat(64):undefined,
    collection:{mode:policy.mode,writable:policy.writable,available:true,changed:0,collected:0,merged:0,pending:0,conflicts:0,omitted:0,recovery_only}}
   root.innerHTML=localize(pane(detail,'changes'))
  }
  const control=(scope,arg)=>scope.querySelector('[data-do="collection"][data-arg="'+arg+'"]')
  const checkSharing=mode=>{
   const warning=tr('自动同步到其他工作区','auto-sync to other workspaces')
   const action=tr('站点或保密级别不同，请使用独立目录','Use separate folders for different sites or confidentiality levels')
   const enabled=policy.writable&&mode==='merge'
   check(fields.innerText.includes(warning)===enabled&&fields.innerText.includes(action)===enabled,'sharing hint only for automatic merges')
  }
  const open=async()=>{
   render()
   await flow(control(root,'policy:'+bundle).dataset.arg)
   check(requests.at(-1).op==='get'&&requests.at(-1).bundle===bundle,'policy request')
   const live=find('#collectionLive'),del=find('#collectionDelete')
   check(find('input[type=radio]:checked').value===policy.mode,'saved mode')
   checkSharing(policy.mode)
   check(!!live===!!(policy.writable&&policy.can_stream)&&!!del===!!(policy.writable&&!policy.locked),'feature availability')
   check(!!live?.checked===!!policy.after_command&&!!del?.checked===!!policy.delete_files,'saved flags')
   for(const box of [live,del])if(box)check(box.disabled===(policy.mode!=='merge'),'merge-only permission')
   const early=find('#collectionDeleteLive')
    check(!!early===!!(live&&del)&&!!early?.checked===!!policy.delete_after_command,'saved early deletion')
    return {live,del,early}
  }
  const change=async(mode,after_command,delete_files,delete_after_command=false)=>{
   const {live,del,early}=await open()
   const before=requests.length,version=policy.version,refresh=refreshes
   const radio=find('input[value="'+mode+'"]')
   radio.click()
   checkSharing(mode)
   if(mode==='merge'){
    if(live.checked!==after_command)live.click()
    if(del.checked!==delete_files)del.click()
     check(early.disabled===!(after_command&&delete_files),'early deletion requires both grants')
     if(early.checked!==delete_after_command)early.click()
   }
   await save()
   const sent=requests.at(-1)
   check(requests.length===before+1&&sent.op==='set'&&sent.bundle===bundle&&sent.mode===mode,'single submission')
   check(sent.after_command===after_command&&sent.delete_files===delete_files&&sent.delete_after_command===delete_after_command,'submitted flags')
   check(sent.expected_version===version&&sent.workspace_version===7&&!!sent.operation_id&&refreshes===refresh+1,'version and refresh')
   dismiss()
  }
  await open()
  check(fields.textContent.includes(tr('命令成功后提前写回','Write back after successful commands'))&&
   fields.textContent.includes(tr('自动合并时同步删除','Include deletions in automatic merges')),'localized choices')
  await save()
  check(requests.length===1&&!refreshes,'legacy review stays unchanged')
  dismiss()
  policy.mode='merge'
  await open()
  await save()
  check(requests.length===2&&!refreshes,'legacy merge stays unchanged')
  dismiss()
  const cancelled=await open()
  cancelled.live.click()
  cancelled.del.click()
  dismiss()
  check(requests.length===3&&!refreshes,'cancelled settings do not submit')
  await change('merge',true,false)
  await change('merge',true,true)
  await change('merge',true,true,true)
   await change('merge',false,true)
  await change('merge',false,false)
  await change('merge',true,true)
  await change('review',false,false)
  await open()
  find('input[value=merge]').click()
  find('#collectionLive').click()
  invalid=true
  const prior=refreshes
  await rejects(save)
  check(refreshes===prior,'reject mismatched receipt')
  invalid=false
  dismiss()
  delete policy.can_stream
  const legacy=await open()
  check(!legacy.live&&!!legacy.del,'old policy does not imply live permission')
  dismiss()
  policy={...policy,can_stream:false,locked:true}
  await open()
  dismiss()
  policy={...policy,writable:false,locked:false}
  await open()
  check(find('input[value=merge]').disabled,'read only workspace')
  dismiss()
  policy={...policy,writable:true,mode:'merge'}
  const stillPending=tr('请先核对本批未还原的文件','Review the files left in this batch')
  for(const status of ['cancelled','failed','interrupted','closed']){
   render(status)
   check(!control(root,'inspect:0'),'no recovery without a receipt')
   render(status,true)
   const inspect=control(root,'inspect:0')
   check(inspect?.textContent===tr('核对已写回的文件','Review files written before the task stopped'),'recovery entry')
   const before=requests.length
   await rejects(()=>flow('collect:0'))
   check(requests.length===before,'no new merge in recovery')
   await flow(inspect.dataset.arg)
   const undo=control(fields,'undo:0')
   check(requests.at(-1).op==='inspect'&&requests.at(-1).expected_version===8&&
    undo?.textContent.includes(tr('撤销上次写回','Undo last merge'))&&!control(fields,'policy:'+bundle),'undo only')
   await flow(undo.dataset.arg)
   check(!find('#undoAdded').checked&&requests.length===before+1,'confirmation required')
   if(status==='cancelled'){
    dismiss()
    check(requests.length===before+1,'cancel does not undo')
    continue
   }
   if(status==='failed'){
    detail={...detail,event:9}
    await rejects(save)
    check(requests.length===before+1,'stale undo blocked')
    dismiss()
    continue
   }
   if(status==='closed')find('#undoAdded').click()
   await save()
   const sent=requests.at(-1)
   check(sent.op==='undo'&&sent.job_id===job_id&&sent.batch===batch&&sent.confirmed&&!!sent.operation_id&&
    sent.remove_additions===(status==='closed')&&requests.length===before+2,'confirmed undo')
   check(!control(fields,'inspect:0')&&fields.textContent.includes(tr('已还原','Restored')),'last receipt cleared')
   check(!find('pre')&&!fields.textContent.includes(stillPending),'complete undo has no warning')
   dismiss()
  }
  const skipped=['new.txt','gone.js','本机/&lt;file&gt;.ts','backup.md']
  undoResult={restored:['sample.js'],already:['same.md'],skipped,
   missing:[skipped[1]],conflicts:[skipped[2]],unavailable:[skipped[3]],
   keepable:[{file:skipped[2],proof:'a'.repeat(64)},{file:skipped[1],proof:'b'.repeat(64)}]}
  render('interrupted',true)
  const before=requests.length
  await flow('inspect:0')
  await flow('undo:0')
  check(!find('#undoAdded').checked&&requests.length===before+1,'partial undo still needs confirmation')
  await save()
  const groups=[...fields.querySelectorAll('pre[data-user-content]')]
  check(groups.length===4&&fields.textContent.includes(stillPending),'pending batch notice and groups')
  const reasons=[tr('其他跳过项','Other skipped files'),tr('本机文件缺失','Missing local files'),
   tr('本机版本冲突','Local conflicts'),tr('写回前的备份不可用','The pre-merge backup is unavailable')]
  for(const [i,file] of skipped.entries()){
   const list=groups.find(el=>el.textContent===file)
   check(list?.previousElementSibling?.textContent.includes(reasons[i]),'file listed under its own reason '+i)
  }
  for(const label of [tr('已还原 1','Restored 1'),tr('已是原版本 1','Already restored 1'),tr('跳过 4','Skipped 4'),
   tr('其中冲突 1','Including conflicts 1'),tr('缺失 1','Missing 1')])
   check(fields.textContent.includes(label),'undo counts retained')
  check(control(fields,'inspect:0')&&requests.length===before+2&&requests.at(-1).op==='undo','no extra scan')
  check(!find('#keepLocal0').checked&&!find('#keepLocal1').checked&&!find('#keepLocal2'),'only proven conflicts can be kept')
  await rejects(save)
  check(requests.length===before+2,'no implicit keep')
  find('#keepLocal0').click()
  await save()
  check(requests.at(-1).keep_local.length===1&&requests.at(-1).keep_local[0].file===skipped[2]&&
    requests.at(-1).confirmed&&!requests.at(-1).remove_additions,'keep only selected version')
  check(fields.textContent.includes(skipped[2])&&fields.textContent.includes('backup.md'),'kept and pending files')
  dismiss()
 }
 async function main(){
  for(const lang of ['zh','en'])await run(lang)
  root.textContent='collection-browser-ok'
 }
 main().catch(error=>{root.textContent='failure '+error.message})
`

test('local collection flags and recovery-only undo in both locales',async t=>{
 const browser=process.env.RELAY_TEST_BROWSER||[
  path.join(process.env.ProgramFiles||'','Google/Chrome/Application/chrome.exe'),
  path.join(process.env['ProgramFiles(x86)']||'','Microsoft/Edge/Application/msedge.exe'),
  '/usr/bin/chromium','/usr/bin/google-chrome'
 ].find(p=>fs.existsSync(p))
 assert.ok(browser,'Set RELAY_TEST_BROWSER to a Chromium executable')
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'relay-collection-'))
 t.after(()=>fs.rmSync(dir,{force:true,recursive:true,maxRetries:8,retryDelay:200}))
 await build({stdin:{resolveDir:process.cwd(),contents:source},bundle:true,platform:'browser',outfile:path.join(dir,'test.js')})
 const page=path.join(dir,'index.html')
 fs.writeFileSync(page,'<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'self\';"><main>pending</main><dialog><div id="fields"></div></dialog><script src="test.js"></script>')
 const {stdout}=await promisify(execFile)(browser,['--headless','--disable-background-networking','--no-first-run',
  '--no-default-browser-check','--disable-sync','--host-resolver-rules=MAP * ~NOTFOUND',
  '--user-data-dir='+path.join(dir,'profile'),'--dump-dom',pathToFileURL(page).href],
  {timeout:30000,windowsHide:true,maxBuffer:1024*1024})
 assert.equal(stdout.match(/<main>([^<]*)<\/main>/)?.[1],'collection-browser-ok')
})
