import {action,isRecord,type Data,type Detail} from './protocol.js'
import {retrySummary} from './retry-settings.js'

const version=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0
const layers:Record<string,string>={
  template:'模板',local:'本机',project:'项目',assistant:'助手',task:'本次任务',
  site:'站点设置',session:'本人调整',provider:'渠道默认',client:'客户端默认'
}
const names:Record<string,string>={
  model:'模型',model_reasoning_effort:'推理档位',model_context_window:'上下文窗口',
  model_auto_compact_token_limit:'原生压缩阈值',model_auto_compact_token_limit_scope:'原生计数范围',
  model_post_turn_compact_threshold_percent:'答复后压缩比例（%）',
  model_verbosity:'回答详细程度',model_reasoning_summary:'推理摘要',
  tool_output_token_limit:'工具输出上限',hide_agent_reasoning:'隐藏推理事件'
}
const field=(k:string)=>Object.hasOwn(names,k)?names[k]:k
const source=(v:unknown)=>typeof v==='string'&&Object.hasOwn(layers,v)?layers[v]:'来源未记录'
const display=(v:unknown)=>typeof v==='boolean'?v?'是':'否':String(v??'—')

// The editor below the task always needs the latest optimistic write version.
// Read old defaults separately and retain only the two display fields.
export async function readConfig(d:Detail):Promise<Data>{
  const assistant_id=d.assistant_id??'default'
  const get=(n?:number)=>action('local_config',{assistant_id,op:'get',version:n})
  const current=await get()
  if(current.assistant_id!==assistant_id||!version(current.version))throw Error('助手或配置版本不匹配，请刷新')
  const saved=d.config_snapshot?.version
  if(!version(saved))return current
  try{
    const prior=saved===current.version?current:await get(saved)
    if(prior.assistant_id===assistant_id&&prior.version===saved&&isRecord(prior.runtime)){
      return {...current,taskDefaults:{version:saved,model:prior.runtime.model,effort:prior.runtime.model_reasoning_effort}}
    }
  }catch{/* A missing historical record must not hide the task's own snapshot. */}
  return current
}

type Rows=[string,unknown][]
function effortStatus(d:Detail){
  const u=d.usage
  if(d.demo)return '本地演练，未调用模型'
  if(u.effort_conflict)return '档位冲突，需核对'
  if(!u.sent_effort){
    if(u.effort||u.cli_effort)return '缺少实发档位记录'
    if(d.status==='queued'||d.status==='awaiting_confirmation')return '尚未启动'
    return '暂无档位回执'
  }
  if(!u.effort)return '已记录发送值，上游未报告'
  if(u.effort===u.sent_effort)return '发送值与报告值一致'
  if((u.native_ultra&&u.sent_effort==='xhigh'&&u.effort==='ultra')||
    (u.native_persistent&&u.sent_effort==='disabled'&&u.effort==='persistent'))
    return '上游报告了客户端原生档位'
  return '发送值与报告值不同，请核对'
}

export function configuration(d:Detail,current?:Data){
  const s=isRecord(d.config_snapshot)?d.config_snapshot:undefined
  const recorded=version(s?.version)
  const sources=isRecord(s?.sources)?s.sources:{}
  const cli=isRecord(s?.cli)?s.cli:{}
  const details:Rows=[]
  const notices:string[]=[]
  const changed=recorded&&version(current?.version)&&s?.version!==current.version
  if(recorded){
    details.push(['助手配置版本',s?.version])
    const prior=isRecord(current?.taskDefaults)?current.taskDefaults:undefined
    if(prior&&prior.version===s?.version){
      details.push(['当时的助手模型',prior.model??'跟随渠道'],['当时的助手档位',prior.effort??'跟随渠道'])
    }else if(current)notices.push('未取到该版本的助手默认值，请以任务快照为准。')
  }else notices.push('这条任务没有完整配置快照，无法核对当时的助手默认值。')
  if(isRecord(s?.continuity)){
    const c=s.continuity
    const rules=[c.interactions!==false?(c.threshold??90)+' 项':'',c.tokens!==false?Math.round(Number(c.token_ratio??.8)*100)+'%':'',
      c.provider!==false?'站点预留 '+(c.provider_reserve??5)+' 轮':''].filter(Boolean)
    details.push(['Relay 自动压缩',c.enabled===false?'关闭':rules.join(' / ')||'无触发条件'],
     ['自动重试',retrySummary(c)],
     ['自动休眠',c.idle===false?'关闭':(c.idle_minutes??10)+' 分钟'],
     ['定期检查点',c.periodic===false?'关闭':(c.checkpoint_every??15)+' 项'])
    if(d.backend!=='sdk')details.push(['Codex 自动压缩',c.native==='custom'?c.native_tokens+' Token':'客户端默认'])
  }
  if(s?.legacy_project===true)notices.push('已跳过未绑定项目编号的旧配置。请在配置中心指定项目后重新保存。')
  if(typeof s?.project_id==='string'&&version(s.project_version)){
    details.push(['项目配置',s.project_id+' · '+(s.project_version?'版本 '+s.project_version:'无独立设置')])
  }
  const setting=(key:string,value:unknown)=>display(value)+(Object.hasOwn(sources,key)?' · '+source(sources[key]):'')
  details.push(['任务模型',setting('model',s?.model??d.model)],['任务档位',setting('model_reasoning_effort',s?.effort??d.effort??'默认')])
  const options:Rows=[]
  for(const [key,value] of Object.entries(cli)){
    if(!Object.hasOwn(names,key)||key==='model'||key==='model_reasoning_effort')continue
    options.push([field(key),setting(key,value)])
  }
  const ignored=Array.isArray(s?.ignored)?s.ignored.filter((k):k is string=>typeof k==='string'):[]
  const conflicts:Rows=[]
  if(Array.isArray(s?.conflicts))for(const row of s.conflicts){
    if(isRecord(row)&&typeof row.key==='string')conflicts.push([field(row.key),source(row.to)+' 覆盖 '+source(row.from)])
  }
  const effort:Rows=[['本次指定',d.effort]]
  if(d.backend!=='sdk')effort.push(['CLI 请求',d.usage.cli_effort])
  effort.push(['实际发送',d.usage.sent_effort],['上游报告',d.usage.effort??'未报告'],['兼容状态',effortStatus(d)])
  return {details,options,ignored,conflicts,notices,changed,effort}
}
