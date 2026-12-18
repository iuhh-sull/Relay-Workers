import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {build} from 'esbuild'
import {testTemp} from '../temp.mjs'

// Exercise the shared workspace and task form. Only the WSL image catalog
// and builder are simulated. No actual image, installer or site is contacted.
test('旧镜像一键补齐，历史锁定、安装回执与中英文窄屏',{timeout:18000},async t=>{
 const home=testTemp('image-setup-')
 t.after(()=>fs.rmSync(home,{recursive:true,force:true}))
 const modules=path.resolve('development/tools/browser/node_modules')
 const {default:binary}=await import(path.join(modules,'@sparticuz/chromium/build/esm/index.js'))
 const {chromium}=await import(path.join(modules,'playwright-core/index.mjs'))
 const browser=await chromium.launch({headless:true,executablePath:await binary.executablePath(),
  env:{HOME:home,TMPDIR:home,PATH:process.env.PATH},
  args:binary.args.filter(x=>!/(disable-web-security|disable-site-isolation|disable-features|allow-running-insecure-content|single-process)/.test(x))})
 try{
  const js=(await build({write:false,platform:'browser',bundle:true,stdin:{resolveDir:process.cwd(),contents:`
   import {computeFields,mountCompute} from './frontend/components/compute-fields.ts'
   import {localize,setLocale} from './frontend/components/i18n.ts'
   window.openSettings=(lang,profile)=>{
    setLocale(lang)
    const root=document.querySelector('#fields')
    root.innerHTML=localize(computeFields())
    window.settings=mountCompute(root,profile)
   }`}})).outputFiles[0].text
  const page=await browser.newPage({viewport:{width:360,height:740}})
  page.setDefaultTimeout(3000)
  const errors=[],calls=[]
  const base={name:'default',revision:'image.base',previous:'image.previous',cli:'0.177.4',packages:[],
   installed_packages:['python3','nodejs'],wheels:[],pypi:[],package_managers:false,gpu_mounts:false}
  const items=[base,{...base,name:'default-tools'}]
  let mismatch=false
  page.on('pageerror',err=>errors.push(err.message))
  await page.route('**/*',async route=>{
   const req=route.request()
   if(req.url()==='https://relay.invalid/')return route.fulfill({contentType:'text/html',body:'<dialog open id="modal"><form id="form"><div id="fields"></div></form></dialog>'})
   if(req.url()!=='https://relay.invalid/action')return route.abort()
   const q=req.postDataJSON()
   assert.equal(q.action,'local_images')
   calls.push(q)
   if(q.op==='list')return route.fulfill({json:{items,available:true}})
   assert.equal(q.op,'build')
   const source=items.find(i=>i.name===q.from)
   assert.equal(q.from_revision,source.revision)
   assert.equal(q.expected_revision,'')
   assert.equal(q.cli,source.cli)
   assert.equal(q.confirmed,true)
   assert.ok(q.operation_id&&!items.some(i=>i.name===q.name))
   const revision='image.new'+items.length
   items.push({...source,name:q.name,revision,previous:undefined,gpu_mounts:true,
    package_managers:source.package_managers||q.packages.includes('npm'),
    blender:q.packages.includes('blender-official')?'5.3.1':undefined})
   await route.fulfill({json:{available:true,items,applied_revision:mismatch?'image.different':revision}})
  })
  await page.goto('https://relay.invalid/')
  await page.addStyleTag({content:fs.readFileSync('frontend/style.css','utf8')})
  await page.addScriptTag({content:js})
  const value=()=>page.evaluate(()=>window.settings.value())
  await page.evaluate(()=>{window.openSettings('zh');window.settings.preset('all_allow')})
  await page.locator('#run-prepare').waitFor()
  assert.match(await page.innerText('#run-tool-hint'),/pip.*npm.*GPU.*Blender/)
  assert.deepEqual(calls.map(c=>c.op),['list'])
  await page.click('#run-prepare')
  await page.waitForFunction(()=>document.querySelector('#run-revision').value==='image.new2')
  assert.deepEqual(calls[1].packages,['python3-pip','python3-venv','npm'])
  assert.equal((await value()).image,'default-tools2')
  assert.equal((await value()).memory_gib,32)
  assert.ok(await page.isHidden('#run-prepare'))
  await page.click('#run-blender')
  await page.waitForFunction(()=>document.querySelector('#run-revision').value==='image.new3')
  assert.deepEqual(calls[2].packages,['blender-official'])
  assert.equal((await value()).image,items[3].name)
  assert.equal(calls[2].from,items[2].name)
  assert.equal(base.revision,'image.base')
  await page.evaluate(()=>window.openSettings('en',{image:'default',revision:'image.previous',gpu_access:true}))
  await page.locator('#run-tool-hint').filter({hasText:/previous revision/}).waitFor()
  assert.ok(await page.isHidden('#run-prepare'))
  assert.equal((await value()).revision,'image.previous')
  await page.click('#run-profile > summary')
  await page.selectOption('#run-revision','image.base')
  assert.doesNotMatch(await page.innerText('#fields'),/[\u3400-\u9fff]/)
  assert.ok(await page.locator('#fields').evaluate(el=>el.scrollWidth<=el.clientWidth+1))
  mismatch=true
  await page.click('#run-prepare')
  await page.locator('#run-reload').waitFor()
  assert.deepEqual(calls.at(-1).packages,[])
  assert.equal((await value()).revision,'image.base')
  assert.equal((await value()).image,'default')
  await page.click('#run-reload')
  await page.locator('#run-prepare').waitFor()
  assert.deepEqual(calls.map(c=>c.op),['list','build','build','list','build','list'])
  assert.deepEqual(errors,[])
  t.diagnostic('Chromium '+browser.version()+' · simulated WSL · explicit Blender · no replacement on stale reply')
 }finally{await browser.close()}
})
