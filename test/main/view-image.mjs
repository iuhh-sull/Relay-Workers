// Pinned Codex and the actual Python MCP server, with a synthetic local model.
import assert from 'node:assert/strict'
import {test} from 'node:test'
import {randomUUID} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {load,eventFrames,message,syntheticCall,assertDeniedReceipt} from '../demo/official-cli.mjs'

test('只读副本内原生看图调用传递像素，拒绝越界、链接和伪装图片',{timeout:26000},async t=>{
 const source=execFileSync('/usr/bin/python3',['-IB','-c',`
from PIL import Image, PngImagePlugin
import sys
extra=PngImagePlugin.PngInfo()
extra.add_text('Comment','metadata-must-stay-local')
Image.new('RGB',(31,18),(7,109,241)).save(sys.stdout.buffer,format='PNG',pnginfo=extra)`])
 const call=input=>({...syntheticCall('view_image',{}),input})
 const actions=[
  call('image((await tools.view_image({path:"/work/render.png"})).image_url)'),
  call('const p=await tools.mcp__box__view_image({path:"linked.png"}); image(p.content[0])'),
  call('image(await tools.view_image({path:"../render.png"}))'),
  {type:'function_call',name:'view_image',id:'fc_'+randomUUID(),call_id:'call_'+randomUUID(),status:'completed',arguments:'{"path":"invalid.png"}'}
 ]
 const local=[]
 const {api,requests}=await load({after:fn=>local.push(fn)},'view-image',(body,n,work)=>{
  const link=path.join(work,'linked.png')
  if(n===2)fs.symlinkSync('render.png',link)
  if(n===3)fs.unlinkSync(link)
  return eventFrames(actions[n-1]??message('DONE'),body.model)
 })
 const job=api.jobInput.parse({classification:'approved-copy',provider:'xingchi',approved_providers:['xingchi'],
  task:'查看副本里的渲染图。',role:'reviewer',effort:'xhigh',model:'gpt-6.3-astra',workspace:'isolated-copy',
  tools:['filesystem'],file_access:'read',network:'disabled',timeout:40})
 const {id,revision}=api.create(randomUUID(),job,'xingchi',new Map([['render.png',source],['invalid.png',Buffer.from('not a raster')]]))
 const run=api.attend(id,new api.DeskSession(id,revision))
 t.after(async()=>{
  try{api.requestStop(id,'cancel');await run}finally{for(const close of local)await close()}
 })
 let r
 for(let i=0;i<225;i++){
  r=api.read(id)
  if(['answered','failed','interrupted','closed'].includes(r.status))break
  await delay(70)
 }
 const receipt=i=>requests[i+1]?.input.find(x=>x.call_id===actions[i].call_id&&x.type.endsWith('_call_output'))?.output
 const detail=JSON.stringify([r.status,r.error,r.activity.slice(-5),requests.length,receipt(0)]).slice(0,1400)
 assert.equal(r.status,'answered',detail)
 assert.equal(requests.length,5,detail)
 assert.match(JSON.stringify(requests[0]),/mcp__box__view_image/)
 const image=receipt(0).find(x=>x.type==='input_image')
 assert.match(image?.image_url??'',/^data:image\/png;base64,/,detail)
 const png=Buffer.from(image.image_url.split(',')[1],'base64')
 assert.equal(png.includes('metadata-must-stay-local'),false)
 execFileSync('/usr/bin/python3',['-IB','-c',`
from PIL import Image
import sys
picture=Image.open(sys.stdin.buffer)
assert picture.size==(31,18) and picture.getpixel((0,0))==(7,109,241)`],{input:png})
 assert.match(JSON.stringify(receipt(1)),/outside_work_dir/)
 assertDeniedReceipt(requests[3],actions[2].call_id,'path')
 assert.match(JSON.stringify(receipt(3)),/invalid_image/)
 assert.deepEqual(r.result.evidence.filter(x=>x.tool==='view_image'&&x.state!=='started').map(x=>x.state),['finished','failed','failed'])
 assert.equal(JSON.stringify(r.result.evidence).includes('base64'),false)
})
