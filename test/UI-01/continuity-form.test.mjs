import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'

const {outputFiles}=await build({stdin:{contents:"export * from './frontend/components/continuity.ts';export * from './frontend/components/sites.ts'",resolveDir:process.cwd()},bundle:true,write:false,platform:'browser',format:'esm'})
const ui=await import('data:text/javascript;base64,'+Buffer.from(outputFiles[0].contents).toString('base64'))

test('压缩继承值不写入表单，明确关闭与零值分别保留',()=>{
 const page=ui.continuityFields('task',{enabled:true,threshold:93},{interactions:false})
 assert.match(page,/跟随站点 · 开启/)
 assert.match(page,/placeholder="93"/)
 assert.doesNotMatch(page,/value="93"/)
 assert.match(page,/value="off" selected/)
 assert.equal(ui.readContinuity({threshold:'',continuity_enabled:''}),undefined)
 assert.deepEqual(ui.readContinuity({continuity_enabled:'off',continuity_provider:'on',provider_reserve:'0',token_ratio:'0.01',
  continuity_native:'custom',native_tokens:'345',continuity_native_scope:'body_after_prefix',native_post_turn_percent:'0'}),
  {enabled:false,provider:true,provider_reserve:0,token_ratio:0.01,native:'custom',native_tokens:345,native_scope:'body_after_prefix',native_post_turn_percent:0})
 for(const invalid of [{threshold:'0'},{token_ratio:'1.1'},{provider_reserve:'-1'},{verify_at:'10001'},{continuity_native:'off'},
  {continuity_native:'custom'},{continuity_native:'custom',native_tokens:'0'},{native_post_turn_percent:'101'}])
  assert.throws(()=>ui.readContinuity(invalid))
})
test('站点压缩与并发、用量、暂停设置同时保存，允许取消单独覆盖',()=>{
 const policy=ui.readPolicy({paused:'yes',concurrency:'5',main:'1',other:'1',requests:'3',requestsSeconds:'2.5',tokens:'700',
  tokensSeconds:'60',continuity_tokens:'off',threshold:'1',continuity_fallback:'on'})
 assert.deepEqual(policy,{paused:true,concurrency:5,reserved:{main:1,other:1},requests:{limit:3,windowMs:2500},
  tokens:{limit:700,windowMs:60000},continuity:{tokens:false,threshold:1,fallback:true}})
 assert.equal(ui.readPolicy({continuity_enabled:''},true),null)
})
