import {isRecord,type Data} from './protocol.js'
import {e} from './view.js'
import {t} from './i18n.js'
import {readRetryFields,retryFields,updateRetryFields,type RetrySettings} from './retry-settings.js'

const switches={
 enabled:'Relay 自动压缩',interactions:'按交互项触发',tokens:'按上下文占用触发',provider:'按站点剩余轮次触发',
 idle:'空闲自动休眠',periodic:'定期保存检查点',stuck_detection:'卡死自动检测（零进展软暂停）',fallback:'压缩失败后同站接续',prepare:'准备交接材料',remind:'提醒接续',verify:'核对交接材料'
}
const limits={
 idle_minutes:['空闲分钟数',1,10000],checkpoint_every:['每隔多少交互项保存',1,10000],
 stuck_threshold:['卡死判定阈值（连续重复次数）',3,20],
 threshold:['交互项阈值',1,10000],token_ratio:['占用比例',0.01,1],provider_reserve:['预留站点轮次',0,10000],
 prepare_at:['准备时的交互项数',1,10000],remind_at:['提醒时的交互项数',1,10000],verify_at:['核对时的交互项数',1,10000],
 native_tokens:['自定义 Token 阈值',1,100000000],native_post_turn_percent:['答复后压缩比例（%）',0,100]
} as const
const modes={default:'Codex 默认阈值',custom:'自定义阈值'}
const scopes={total:'全部上下文',body_after_prefix:'前缀之后的正文'}
type Switch=keyof typeof switches
type Limit=keyof typeof limits
export type Continuity=RetrySettings&Partial<Record<Switch,boolean>&Record<Limit,number>&{
 native:keyof typeof modes,native_scope:keyof typeof scopes
}>
type Layer='site'|'task'
const keys=<T extends object>(o:T)=>Object.keys(o) as (keyof T)[]
const setting=(v:unknown):Data=>isRecord(v)?v:{}
const prefix='continuity_'
const state=(v:unknown)=>v===true?'开启':v===false?'关闭':''
const choices=(key:string)=>key==='native'?modes:key==='native_scope'?scopes:{on:'开启',off:'关闭'}
function follows(layer:Layer,key:string,base:Data){
 const v=base[key]
 const text=key==='native'||key==='native_scope'?
  Object.entries(choices(key)).find(([k])=>k===v)?.[1]:state(v)
 return (layer==='site'?'沿用默认':'跟随站点')+(text?' · '+text:'')
}
function placeholder(key:Limit,base:Data){
 if(typeof base[key]==='number')return String(base[key])
 return ({idle_minutes:'10',checkpoint_every:'15',stuck_threshold:'4',prepare_at:'交互项阈值 − 15',remind_at:'交互项阈值 − 10',verify_at:'交互项阈值 − 5',
  native_tokens:'1 至 100000000',native_post_turn_percent:'0 至 100',token_ratio:'0.01 至 1',
  provider_reserve:'0 至 10000',threshold:'1 至 10000'})[key]
}

export function continuitySummary(value:unknown){
 const c=setting(value)
 return 'Relay '+(state(c.enabled)||'沿用默认')+' · Codex '+
  (c.native==='custom'&&typeof c.native_tokens==='number'?c.native_tokens+' Token':'默认阈值')
}

// Render only overrides as form values. Inherited values stay in hints, even
// when changing the selected site while editing an unfinished task.
export function continuityFields(layer:Layer,inherited?:unknown,overrides?:unknown){
 const base=setting(inherited),saved=setting(overrides)
 const choose=(key:Switch|'native'|'native_scope')=>{
  const title=key==='native'?'Codex 原生自动压缩':key==='native_scope'?'原生计数范围':switches[key]
  const value=typeof saved[key]==='boolean'?(saved[key]?'on':'off'):saved[key]
  return '<label>'+title+'<select name="'+prefix+key+'"><option value="">'+e(follows(layer,key,base))+'</option>'+
   Object.entries(choices(key)).map(([v,label])=>'<option value="'+v+'"'+(v===value?' selected':'')+'>'+label+'</option>').join('')+
   '</select></label>'
 }
 const number=(key:Limit)=>{
  const [title,min,max]=limits[key]
  const custom=key==='native_tokens'?(saved.native==='custom'?' required':' disabled'):''
  return '<label>'+title+'<input type="number" name="'+key+'" min="'+min+'" max="'+max+'" step="'+
   (key==='token_ratio'?'any':1)+'" value="'+e(saved[key])+'" placeholder="'+e(placeholder(key,base))+'"'+custom+'></label>'
 }
 const pair=(a:Switch,b:Limit)=>'<div class="grid">'+choose(a)+number(b)+'</div>'
 return retryFields(layer,base,saved)+'<details data-continuity="'+layer+'"><summary>自动接续参数 · Relay 与 Codex 压缩</summary>'+
  '<p>'+(layer==='task'?'只调整本次任务。未指定的项目跟随所选站点。':'未指定的项目沿用本站默认值。')+
  '关闭 Relay 不影响手动 Compact，也不会关闭 Codex 原生自动压缩。</p>'+
  '<label>常用预设<select data-preset><option value="">逐项调整</option><option value="native">仅原生自动压缩</option><option value="short">90 项与 80% 上下文</option><option value="context">仅按 80% 上下文</option></select></label>'+
  '<h3>Relay 自动压缩</h3><div class="grid">'+choose('enabled')+choose('fallback')+'</div>'+
  '<small>每种触发条件可单独开关。保留数字后关闭对应条件，该条件不触发压缩。占用比例 0.8 表示 80%。</small>'+
  pair('interactions','threshold')+pair('tokens','token_ratio')+pair('provider','provider_reserve')+
  '<details><summary>交接准备与提醒</summary>'+
  '<small>可分别指定交互项数。未设定时，依次在交互项阈值前 15、10、5 项处理。</small>'+
  pair('prepare','prepare_at')+pair('remind','remind_at')+pair('verify','verify_at')+'</details>'+
  '<details><summary>休眠、检查点与卡死检测</summary>'+
  '<small>独立于压缩，绝不做 Token 硬截断。卡死检测仅在连续零进展重复失败或空转时提示并软暂停，保留完整终端与副本。</small>'+
  pair('idle','idle_minutes')+pair('periodic','checkpoint_every')+pair('stuck_detection','stuck_threshold')+'</details>'+
  '<h3>Codex 原生自动压缩</h3><div class="grid">'+choose('native')+number('native_tokens')+'</div>'+
  '<small>原生阈值还受模型上下文 90% 的上限约束。设为 0 不能关闭原生自动压缩。</small>'+
  '<details><summary>原生计数范围与答复后压缩</summary><div class="grid">'+choose('native_scope')+number('native_post_turn_percent')+'</div>'+
  '<small>答复后压缩比例可填 0 至 100。0 只关闭答复后压缩，留空继承。</small></details></details>'
}

export function updateContinuity(form:HTMLFormElement,inherited?:unknown){
 updateRetryFields(form,inherited)
 const root=form.querySelector<HTMLElement>('[data-continuity]')
 if(!root)return
 const layer=root.dataset.continuity==='site'?'site':'task',base=setting(inherited)
 for(const key of [...keys(switches),'native','native_scope']){
  const select=root.querySelector<HTMLSelectElement>('[name="'+prefix+key+'"]')!
  select.options[0].textContent=t(follows(layer,key,base))
 }
 for(const key of keys(limits))root.querySelector<HTMLInputElement>('[name="'+key+'"]')!.placeholder=t(placeholder(key,base))
 const preset=root.querySelector<HTMLSelectElement>('[data-preset]')
 if(preset)preset.onchange=()=>{
  const selected=preset.value
  if(!selected)return
  const values:Record<string,string>={enabled:selected==='native'?'off':'on',native:'default'}
  if(selected!=='native')Object.assign(values,{interactions:selected==='short'?'on':'off',threshold:'90',tokens:'on',token_ratio:'0.8',
    provider:selected==='short'?'on':'off',provider_reserve:'5',prepare:'on',remind:'on',verify:'on',prepare_at:'',remind_at:'',verify_at:''})
  for(const [key,value] of Object.entries(values)){
   const item=root.querySelector<HTMLInputElement>('[name="'+(key in switches||key==='native'?prefix:'')+key+'"]')
   if(item)item.value=value
  }
  sync()
 }
 const mode=root.querySelector<HTMLSelectElement>('[name="continuity_native"]')!
 const tokens=root.querySelector<HTMLInputElement>('[name="native_tokens"]')!
 const sync=()=>{
  tokens.disabled=mode.value!=='custom'
  tokens.required=!tokens.disabled
 }
 mode.onchange=sync
 sync()
}

export function readContinuity(fields:Record<string,string>):Continuity|undefined{
 const value:Continuity=readRetryFields(fields)
 for(const key of keys(switches)){
  const v=fields[prefix+key]
  if(!v)continue
  if(v!=='on'&&v!=='off')throw Error('请核对'+switches[key]+'的开关')
  value[key]=v==='on'
 }
 const mode=fields.continuity_native,scope=fields.continuity_native_scope
 if(mode){
  if(mode!=='default'&&mode!=='custom')throw Error('请核对 Codex 原生压缩模式')
  value.native=mode
 }
 if(scope){
  if(scope!=='total'&&scope!=='body_after_prefix')throw Error('请核对 Codex 原生计数范围')
  value.native_scope=scope
 }
 for(const key of keys(limits)){
  if(key==='native_tokens'&&mode!=='custom')continue
  const raw=fields[key]?.trim()
  if(!raw)continue
  const [title,min,max]=limits[key],n=Number(raw)
  if(!Number.isFinite(n)||n<min||n>max||key!=='token_ratio'&&!Number.isSafeInteger(n))
   throw Error(title+'请填写 '+min+' 至 '+max+(key==='token_ratio'?' 的数值':' 之间的整数'))
  value[key]=n
 }
 if(mode==='custom'&&value.native_tokens===undefined)throw Error('请填写 Codex 原生压缩的自定义 Token 阈值')
 return Object.keys(value).length?value:undefined
}
