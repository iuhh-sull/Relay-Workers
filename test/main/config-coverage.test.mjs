import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import path from 'node:path'
import {desk,mcp,plugin,sandbox} from '../demo/helpers.mjs'

const assistant_id='配置核对'
const update=expected_version=>({expected_version,operation_id:randomUUID(),assistant_id})
const cli={model_context_window:65536,model_verbosity:'high',tool_output_token_limit:4096,
  model_reasoning_summary:'concise',hide_agent_reasoning:false}

// Use the actual 2.0 overlay selected by build.mjs. Only evaluate the argument
// builder in the package. No CLI, provider or inference is started.
function argumentsFor(ctx,snapshot){
  const script=[
    'import json, runpy, sys',
    'args=runpy.run_path(sys.argv[1])["arguments"]',
    'print(json.dumps(args(json.load(sys.stdin), 0, "mock")))'
  ].join('\n')
  return JSON.parse(execFileSync(process.platform==='win32'?'python':'python3',['-I','-B','-c',script,path.join(plugin,'sandbox/client.py')],
    {cwd:ctx.root,env:ctx.env,input:JSON.stringify(snapshot),encoding:'utf8'}))
}

test('正式包的 MCP、工作台与随包 Python 对齐助手版本、任务覆盖和隔离 CLI 启动参数',async t=>{
  const ctx=sandbox(t)
  const {server,post}=await desk(t,ctx,false)
  const call=await mcp(t,ctx,server)
  const settings={model:'gpt-6.3-astra',model_reasoning_effort:'persistent',...cli}
  const catalog=await call('assistant_capabilities')
  const active=catalog.items.filter(row=>row.available).map(row=>row.name)
  for(const name of Object.keys(settings))assert.ok(active.includes(name),name)
  t.diagnostic(catalog.cliVersion+' · '+catalog.count+' 项目录 · '+active.length+' 项可装配')
  const created=await call('assistant_create',{...update(0),values:{...settings,model_verbosity:'low',approval_policy:'never'}})
  const request={assistant_id,provider:'xingchi',task:'仅核对配置',config_version:created.version,cli:{model_verbosity:'high'}}
  const {id}=await post('new',request)
  const details=()=>post('detail',{id})
  const initial=await details()
  assert.equal(initial.status,'awaiting_confirmation')
  const snapshot=initial.config_snapshot
  assert.equal(snapshot.sources.model_verbosity,'task')
  assert.ok(snapshot.ignored.includes('approval_policy'))
  assert.deepEqual(snapshot.cli,cli)
  const args=argumentsFor(ctx,snapshot)
  assert.equal(args[args.indexOf('--model')+1],settings.model)
  assert.equal(args[args.indexOf('--ask-for-approval')+1],'on-request')
  for(const [name,value] of Object.entries({...cli,model_reasoning_effort:settings.model_reasoning_effort})){
    const index=args.indexOf(name+'='+JSON.stringify(value))
    assert.ok(index>0&&args[index-1]==='-c',name)
  }
  assert.ok(!args.some(arg=>arg.startsWith('approval_policy=')))
  const next=await call('assistant_config',{...update(1),op:'set',values:{model_reasoning_effort:'ultra'}})
  assert.equal(next.version,2)
  await post('new',request,400)
  assert.deepEqual((await details()).config_snapshot,snapshot)
  const historical=await post('action',{action:'local_config',op:'get',assistant_id,version:1})
  assert.equal(historical.runtime.model_reasoning_effort,'persistent')
  assert.equal(historical.runtime.model_verbosity,'low')
  const exportData=await call('assistant_config',{op:'export',assistant_id})
  assert.deepEqual(exportData.omitted,['approval_policy'])
  const {values,cliVersion}=exportData
  const imported=await call('assistant_config',{...update(0),assistant_id:'新助手',op:'import',values,cliVersion})
  assert.deepEqual(imported.runtime,next.runtime)
  await call('assistant_config',{...update(2),op:'rollback',version:1})
  const restored=await post('action',{action:'local_config',op:'get',assistant_id})
  assert.equal(restored.version,3)
  assert.deepEqual(restored.runtime,created.runtime)
  assert.deepEqual((await call('worker_status',{job_id:id})).config_snapshot,snapshot)
  await post('cancel',{id})
})
