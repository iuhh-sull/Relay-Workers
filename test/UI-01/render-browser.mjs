import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import fs from 'node:fs'
import {crc32,deflateSync} from 'node:zlib'
import {setTimeout as delay} from 'node:timers/promises'
import {ptyFixture} from './pty-fixture.mjs'

function png(width,height){
 const number=v=>{const b=Buffer.alloc(4);b.writeUInt32BE(v);return b}
 const chunk=(key,data)=>{
  const bytes=Buffer.concat([Buffer.from(key),data])
  return Buffer.concat([number(data.length),bytes,number(crc32(bytes))])
 }
 return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),
  chunk('IHDR',Buffer.concat([number(width),number(height),Buffer.from([8,2,0,0,0])])),
  chunk('IDAT',deflateSync(Buffer.alloc((3*width+1)*height))),chunk('IEND',Buffer.alloc(0))])
}

test('中英文工作台检测、取消与下载模拟渲染帧，窄屏无横向溢出',{timeout:30000},async t=>{
 const adapter={name:'render-fixture',setup(b){
  b.onLoad({filter:/\/src\/application\/render-engine\.ts$/},args=>{
   const source=fs.readFileSync(args.path,'utf8')
   const start=source.indexOf(' if(process.platform!==')
   assert.ok(start>0)
   return {loader:'ts',contents:source.slice(0,start)+' return globalThis.fixtureRender(req,scene,signal,notify)\n}'}
  })
 }}
 const f=await ptyFixture(t,false,undefined,[adapter],0)
 const job=f.api.jobInput.parse({task:'Synthetic render',classification:'approved-copy',tools:['filesystem','shell'],
  workspace:'isolated-copy',provider:'fixture',approved_providers:['fixture'],command_review:false})
 const scene='scene/'+('a'.repeat(90))+'.blend'
 const entry=f.api.create(randomUUID(),job,'fixture',new Map([[scene,Buffer.from('BLENDER-v503-test')]]))
 entry.compute={image:'default',gpu:'hybrid',vram_mib:2048,cpu_percent:200,memory_gib:4,disk_mib:0,
  agents:{max_threads:0,max_depth:1,concurrency:1}}
 entry.status='answered'
 f.api.persist(entry)
 f.track(entry.id,['answered'])
 const frame=png(1280,720)
 const hash=data=>createHash('sha256').update(data).digest('hex')
 let starts=0
 globalThis.fixtureRender=async(req,source,signal,notify)=>{
  const report={mode:'hybrid',engine:'OPTIX',device:'NVIDIA GeForce RTX 5080 + CPU',
   telemetry:{gpu_name:'NVIDIA GeForce RTX 5080',utilization:62,vram_used_mib:1024,vram_total_mib:16384}}
  if(req.op==='probe')return {report,data:Buffer.alloc(0),sha256:hash(Buffer.alloc(0))}
  starts++
  notify({...report,progress:35})
  await delay(starts===1?20000:80,undefined,{signal})
  return {report:{mode:'cpu',engine:'CPU',device:'CPU',fallback:'vram'},data:frame,sha256:hash(frame)}
 }
 t.after(()=>{delete globalThis.fixtureRender})
 const {page}=await f.open('Render')
 await page.setViewportSize({width:320,height:780})
 const click=s=>page.locator(s).click()
 const open=async()=>{
  await click('#taskSettings')
  await click('#taskOptions [data-do=render]')
  await page.locator('#renderDesk').waitFor()
 }
 const layout=async name=>{
  await page.evaluate(()=>document.fonts.ready)
  const overflow=await page.locator('#fields').evaluate(root=>
   [root,...root.querySelectorAll('*')].filter(el=>el.clientWidth&&el.scrollWidth>el.clientWidth+2&&el.tagName!=='OPTION')
    .map(el=>[el.id||el.className||el.tagName,el.scrollWidth,el.clientWidth]))
  if(process.env.RELAY_UI_EVIDENCE)await page.screenshot({path:'development/tests/render-240/'+name+'.png'})
  assert.deepEqual(overflow,[])
 }
 await open()
 assert.equal(await page.innerText('#dialogTitle'),'场景渲染')
 await click('#renderProbe')
 await page.locator('#renderDevice').filter({hasText:'5080'}).waitFor()
 assert.match(await page.innerText('#renderDevice'),/62%/)
 await click('#renderStart')
 await page.locator('#renderState progress').waitFor()
 await layout('zh-running')
 await click('[data-render-cancel]')
 await page.locator('#renderState').filter({hasText:'已取消'}).waitFor()
 await click('#form [data-do=dismiss]')
 await page.selectOption('#language','en')
 await open()
 assert.equal(await page.innerText('#dialogTitle'),'Scene rendering')
 await click('#renderStart')
 await page.locator('[data-render-file]').waitFor()
 assert.match(await page.innerText('#renderState'),/Switched to CPU/)
 assert.doesNotMatch(await page.innerText('#modal'),/[\u3400-\u9FFF]/)
 await layout('en-complete')
 const downloading=page.waitForEvent('download')
 await click('[data-render-file]')
 const downloaded=await downloading
 assert.match(downloaded.suggestedFilename(),/^frame-1-[a-f0-9]{8}\.png$/)
 assert.deepEqual(fs.readFileSync(await downloaded.path()),frame)
 assert.equal(starts,2)
 assert.deepEqual(f.errors,[])
})
