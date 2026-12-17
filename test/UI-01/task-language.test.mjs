import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'

const result=await build({stdin:{resolveDir:process.cwd(),contents:[
 "export {banner} from './frontend/components/view.ts'",
 "export {setLocale,t} from './frontend/components/i18n.ts'",
 "export {reasons} from './src/permissions/denial.ts'"
].join('\n')},bundle:true,platform:'node',write:false,format:'esm'})
const {banner,setLocale,t,reasons}=await import('data:text/javascript;base64,'+Buffer.from(result.outputFiles[0].contents).toString('base64'))
const set=lang=>{
 globalThis.document={documentElement:{}}
 try{setLocale(lang)}finally{delete globalThis.document}
}
test('英文任务工具拒绝和重载异常可读，任务预算按多个单位展示',()=>{
 set('en')
 assert.equal(t('90 秒 · 1 轮 · 3000 Token'),'90s · 1 turn · 3000 tokens')
 assert.equal(t('3 轮 · 12 Token'),'3 turns · 12 tokens')
 for(const message of Object.values(reasons)){
  const denied=banner({status:'running',tool_status:{},permission_notice:{message,alternative:'请按当前声明调用工具，无法使用时直接用文字回答。'}},0)
  assert.match(denied,/Continuing with the current permissions/)
  assert.doesNotMatch(denied,/[\u3400-\u9FFF]/)
 }
 const failed=banner({status:'answered',tool_status:{reload:{state:'failed',message:'未生成可恢复的工作副本'},pending:['run']}},0)
 assert.match(failed,/Reload failed.*No recoverable working copy/)
 assert.doesNotMatch(failed,/[\u3400-\u9FFF]/)
 set('zh')
 assert.equal(t('90 秒 · 1 轮 · 3000 Token'),'90 秒 · 1 轮 · 3000 Token')
 const denied=banner({status:'running',tool_status:{},permission_notice:{message:reasons.changed,alternative:'请按当前声明调用工具，无法使用时直接用文字回答。'}},0)
 assert.match(denied,/工具授权已经变化，旧调用未执行。.+正在按原权限继续。/)
})
