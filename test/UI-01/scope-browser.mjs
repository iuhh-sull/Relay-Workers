// Standalone, offline Chromium smoke test. Use RELAY_TEST_BROWSER to override
// the executable. The browser gets a fresh, disposable profile.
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
 import {mountImportTree} from './frontend/components/import-tree.ts'
 import {previewMarkup} from './frontend/components/workspace-view.ts'
 import {setLocale} from './frontend/components/i18n.ts'
 const root=document.querySelector('main')
 const check=(ok,why)=>{if(!ok)throw Error(why)}
 for(const lang of ['zh','en']){
  setLocale(lang)
  const files=['private/passwordless.txt','src/app.ts','src/logs/debug.txt','app.md']
  const project={files,manifest:files.map(file=>({file,bytes:1,sha256:'0'.repeat(64)})),count:4,bytes:4,notes:[],skipped:{}}
  root.innerHTML=previewMarkup(project,new Set())
  let result
  const tree=mountImportTree(root,project,{include:'',ignore:'temp/',fixed:false},next=>{result=next})
  const click=query=>root.querySelector(query).click()
  click('summary')
  click('input[aria-label="private/"]')
  check(result.ignore==='temp/\n/private/'&&!result.files,'directory exclusion')
  click('#treeNone')
  click('input[aria-label="src/"]')
  check(result.include==='/src/'&&!result.files,'include folder')
  click('[data-folder="1"]')
  click('input[aria-label="logs/"]')
  check(result.ignore==='temp/\n/src/logs/','nested folder')
  click('#treeUp')
  click('#treeAll')
  check(result.ignore==='temp/'&&!result.files,'reset scope')
  click('#treeNone')
  click('input[aria-label="app.md"]')
  check(result.files.join(',')==='app.md','single file')
  check((lang==='zh')===/仅导入/.test(root.querySelector('#treeHint').textContent),'selection hint')
  const note='docs/AGENTS.md',entries=['docs/main.ts',note,'other.ts']
  const preview={...project,files:entries,count:3,bytes:3,notes:[{file:note,text:'guidance'},{file:'docs/RULES.md',text:'optional'}],
   manifest:entries.map(file=>({file,bytes:1,sha256:'0'.repeat(64)}))}
  const notes=new Set([note])
  root.innerHTML=previewMarkup(preview,notes)
  const view=mountImportTree(root,preview,{include:'',ignore:'',fixed:false,notes},next=>{result=next})
  const box=root.querySelector('[data-note]')
  click('input[aria-label="docs/"]')
  check(!notes.has(note)&&!box.checked&&box.disabled,'excluded note still enabled')
  click('input[aria-label="docs/"]')
  check(notes.has(note)&&box.checked&&!box.disabled,'approved note was not restored')
  check(!notes.has('docs/RULES.md')&&!root.querySelector('[data-note="1"]').checked,'new note was silently granted')
  const query=root.querySelector('#treeQuery')
  const filter=value=>{query.value=value;query.dispatchEvent(new Event('input'))}
  filter('docs/')
  click('input[aria-label="docs/main.ts"]')
  click('input[aria-label="docs/AGENTS.md"]')
  check(!notes.size&&result.ignore==='/docs/','unchecked descendants must exclude future siblings')
  click('input[aria-label="docs/main.ts"]')
  click('input[aria-label="docs/AGENTS.md"]')
  check(notes.has(note)&&result.files.length===3,'individual files expanded to dynamic folder')
  filter('')
  check(root.querySelector('input[aria-label="docs/"]').indeterminate,'folder must require explicit selection')
  click('input[aria-label="docs/"]')
  check(!result.files&&!result.ignore,'folder selection did not restore dynamic scope')
  click('input[aria-label="other.ts"]')
  view.setLocked(true)
  check(result.ignore==='/other.ts'&&root.querySelector('#treeHint').textContent.startsWith(lang==='zh'?'仅导入':'Only checked'),'explicit lock')
  const lockedFiles=Array.from({length:75},(_,i)=>'part-'+i+'.ts')
  const locked={...project,files:lockedFiles,manifest:lockedFiles.map(file=>({file,bytes:1,sha256:'0'.repeat(64)})),count:75,bytes:75}
  root.innerHTML=previewMarkup(locked,new Set())
  mountImportTree(root,locked,{include:'',ignore:'',fixed:true,readOnly:true},()=>{throw Error('edited proposal')})
  click('summary')
  const immutable=()=>root.querySelector('#treeAll').disabled&&root.querySelector('#treeNone').disabled&&
   root.querySelector('#treeRows input:checked:disabled')&&!root.querySelector('#treeRows input:enabled')
  check(immutable(),'proposal')
  click('#treePages button:last-child')
  check(immutable()&&root.querySelectorAll('#treeRows input').length===5,'paged proposal')
  const search=root.querySelector('#treeQuery')
  search.value='part-71.ts';search.dispatchEvent(new Event('input'))
  check(immutable()&&root.querySelectorAll('#treeRows input').length===1,'filtered proposal')
  const empty={...project,files:[],manifest:[],empty_folder:true,count:0,bytes:0}
  root.innerHTML=previewMarkup(empty,new Set())
  check(!mountImportTree(root,empty,{include:'',ignore:'',fixed:false},()=>{}),'empty folder')
  check(root.textContent.includes(lang==='zh'?'空文件夹':'folder is empty'),'empty hint')
 }
 root.textContent='scope-browser-ok'
`

test('directory scope, reset, individual files and empty folder in both locales',async t=>{
 const browser=process.env.RELAY_TEST_BROWSER||[
  path.join(process.env.ProgramFiles||'','Google/Chrome/Application/chrome.exe'),
  path.join(process.env['ProgramFiles(x86)']||'','Microsoft/Edge/Application/msedge.exe'),
  '/usr/bin/chromium','/usr/bin/google-chrome'
 ].find(p=>fs.existsSync(p))
 assert.ok(browser,'Set RELAY_TEST_BROWSER to a Chromium executable')
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'relay-scope-'))
 t.after(()=>fs.rmSync(dir,{force:true,recursive:true,maxRetries:8,retryDelay:200}))
 await build({stdin:{resolveDir:process.cwd(),contents:source},bundle:true,platform:'browser',outfile:path.join(dir,'test.js')})
 const page=path.join(dir,'index.html')
 fs.writeFileSync(page,'<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="connect-src \'none\';"><main>pending</main><script src="test.js"></script>')
 const {stdout}=await promisify(execFile)(browser,['--headless','--disable-background-networking','--no-first-run',
  '--no-default-browser-check','--disable-sync','--user-data-dir='+path.join(dir,'profile'),'--dump-dom',pathToFileURL(page).href],
  {timeout:30000,windowsHide:true,maxBuffer:1024*1024})
 assert.match(stdout,/<main>scope-browser-ok<\/main>/)
})
