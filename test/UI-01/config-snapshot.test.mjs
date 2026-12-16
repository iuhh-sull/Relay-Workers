import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'

const result=await build({stdin:{resolveDir:process.cwd(),contents:[
  "export {pane} from './frontend/components/view.ts'",
  "export {readView} from './frontend/components/actions.ts'",
  "export {managementPanel} from './frontend/components/management.ts'"
].join('\n')},bundle:true,platform:'browser',write:false,format:'esm',target:'es2022'})
const ui=await import('data:text/javascript;base64,'+Buffer.from(result.outputFiles[0].contents).toString('base64'))
const assistant_id='统计'
const snapshot={schema:2,version:1,provider:'xingchi',model:'task-model',effort:'ultra',
  cli:{model_context_window:64000,hide_agent_reasoning:false,model_verbosity:'high'},
  ignored:['approval_policy','instructions'],sources:{model:'task',model_reasoning_effort:'session',
    model_context_window:'local',hide_agent_reasoning:'assistant',model_verbosity:'project'},
  conflicts:[{key:'model_verbosity',from:'local',to:'project'}],project_id:'alpha',project_version:2}
const detail={job_id:'job-1',assistant_id,task:'统计',provider:'xingchi',backend:'codex',status:'awaiting_confirmation',
  model:'task-model',effort:'ultra',usage:{},config_snapshot:snapshot}
const primary={assistant_id,version:2,runtime:{model:'latest-model',model_reasoning_effort:'low'}}
const older={assistant_id,version:1,runtime:{model:'earlier-model',model_reasoning_effort:'persistent'}}
function mock(t,get){
  const calls=[]
  t.mock.method(globalThis,'fetch',async(route,options)=>{
    const body=JSON.parse(options.body)
    calls.push([route,body])
    const report=get(body)
    return Response.json(report,{status:report.error?400:200})
  })
  return calls
}
test('当前助手与任务绑定的历史版本分开读取，编辑器保留最新版本，任务覆盖逐项注明来源',async t=>{
  const calls=mock(t,v=>v.version===1?{...older,values:{instructions:'旧版全文'}}:primary)
  const extra=await ui.readView(detail,'config')
  const base={assistant_id,op:'get',action:'local_config'}
  assert.deepEqual(calls,[['./action',base],['./action',{...base,version:1}]])
  assert.equal(extra.version,2)
  assert.deepEqual(extra.runtime,primary.runtime)
  assert.equal(JSON.stringify(extra).includes('旧版全文'),false)
  const html=ui.pane(detail,'config',extra)
  for(const value of ['助手配置版本</dt><dd>1','earlier-model','persistent','alpha · 版本 2',
    'task-model · 本次任务','ultra · 本人调整','64000 · 本机','否 · 助手','high · 项目',
    '项目 覆盖 本机','本次未应用的配置项 · approval_policy、instructions','助手配置版本已变化',
    '实际发送</dt><dd>—','上游报告</dt><dd>未报告','修改本次档位'])assert.ok(html.includes(value),value)
  assert.doesNotMatch(html,/latest-model|旧版全文/)
  const editor=ui.managementPanel('config',assistant_id,extra)
  assert.match(editor,/版本 2/)
  assert.match(editor,/latest-model/)
  assert.doesNotMatch(editor,/earlier-model|旧版全文/)
})

test('相同助手版本只读一次，零版本和项目空设置有效，旧项目跳过时明确提醒',async t=>{
  const calls=mock(t,()=>({assistant_id,version:0,runtime:{}}))
  const task={...detail,config_snapshot:{...snapshot,version:0,project_version:0,legacy_project:true}}
  const extra=await ui.readView(task,'config')
  assert.equal(calls.length,1)
  const html=ui.pane(task,'config',extra)
  for(const label of ['助手配置版本</dt><dd>0','alpha · 无独立设置','已跳过未绑定项目编号','当时的助手档位</dt><dd>跟随渠道'])
    assert.ok(html.includes(label),label)
  assert.doesNotMatch(html,/助手配置版本已变化/)
})

test('取不到历史版本或回执不匹配时，不以现值冒充历史值。当前助手错误时保留任务快照',async t=>{
  let old,current=primary
  mock(t,v=>v.version===undefined?current:old)
  for(old of [{error:'不可用'},{...older,assistant_id:'另一个助手'},{...older,version:3}]){
    const extra=await ui.readView(detail,'config')
    const html=ui.pane(detail,'config',extra)
    assert.equal(extra.version,2)
    assert.doesNotMatch(html,/earlier-model|latest-model|当时的助手档位/)
    assert.match(html,/未取到该版本/)
    assert.match(html,/task-model/)
  }
  for(current of [{...primary,assistant_id:'其他'},{...primary,version:-1},{error:'配置读取失败'}]){
    await assert.rejects(ui.readView(detail,'config'))
    const html=ui.pane(detail,'config',undefined,'读取失败')
    assert.match(html,/读取失败/)
    assert.match(html,/task-model/)
  }
})
test('不显示快照中的未核准值，转义来源和项目，旧版不猜值，SDK 与 CLI 的上游记录各自独立',()=>{
  const bad='<img src=bad>'
  const hostile={...snapshot,project_id:bad,cli:{...snapshot.cli,unavailable:'未核准字段'},
    ignored:[bad],conflicts:[null,{key:bad,from:'constructor',to:bad}],sources:{model:bad}}
  const observed={cli_effort:'xhigh',sent_effort:'xhigh',effort:'ultra',native_ultra:true}
  const html=ui.pane({...detail,usage:observed,config_snapshot:hostile},'config')
  assert.match(html,/&lt;img/)
  assert.doesNotMatch(html,/<img|未核准字段/)
  assert.match(html,/任务模型<\/dt><dd>task-model · 来源未记录/)
  assert.match(html,/实际发送<\/dt><dd>xhigh/)
  assert.match(html,/上游报告<\/dt><dd>ultra/)
  const legacy=ui.pane({...detail,legacy:true,config_snapshot:undefined},'config',primary)
  assert.match(legacy,/没有完整配置快照/)
  assert.doesNotMatch(legacy,/修改本次档位|当时的助手档位|latest-model/)
  const sdk=ui.pane({...detail,status:'running',backend:'sdk',config_snapshot:{...snapshot,cli:{}},
    usage:{sent_effort:'high',effort:'medium',effort_conflict:true}},'config')
  assert.doesNotMatch(sdk,/CLI 请求|CLI 启动参数/)
  assert.match(sdk,/上游报告<\/dt><dd>medium/)
  assert.match(sdk,/请求或上报档位冲突/)
})

test('启动前、本机演练、仅有发出记录、原生转换和上游冲突分别说明，不推断未知值',()=>{
  const html=(usage,data={})=>ui.pane({...detail,status:'answered',usage,...data},'config')
  assert.match(html({}, {status:'queued'}),/尚未启动/)
  assert.match(html({}, {demo:true}),/本地演练，未调用模型/)
  assert.match(html({}),/暂无档位回执/)
  assert.match(html({cli_effort:'high'}),/缺少实发档位记录/)
  assert.match(html({sent_effort:'high'}),/已记录发送值，上游未报告/)
  assert.match(html({sent_effort:'high',effort:'high'}),/发送值与报告值一致/)
  assert.match(html({native_persistent:true,sent_effort:'disabled',effort:'persistent'}),/上游报告了客户端原生档位/)
  assert.match(html({native_ultra:true,sent_effort:'xhigh',effort:'ultra'}),/上游报告了客户端原生档位/)
  assert.match(html({sent_effort:'xhigh',effort:'ultra'}),/发送值与报告值不同/)
  assert.match(html({effort_conflict:true}),/档位冲突，需核对/)
})
