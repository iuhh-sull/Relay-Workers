import {isRecord,type Data} from './protocol.js'
import {locale,t} from './i18n.js'
import {escapeHTML as e} from './readable.js'

const modes={continuous:'持续重试 · 每轮 5 次',limited:'有限次数',off:'关闭'}
export type RetryMode=keyof typeof modes
export type RetrySettings={retry_mode?:RetryMode,retries?:boolean,retry_limit?:number}
type Layer='site'|'task'|'process'
const validMode=(value:unknown):value is RetryMode=>typeof value==='string'&&Object.hasOwn(modes,value)
const limit=(value:unknown)=>typeof value==='number'&&Number.isInteger(value)&&value>=1&&value<=100?value:undefined
const row=(value:unknown):Data=>isRecord(value)?value:{}
function effective(s:Data):RetryMode{
 if(validMode(s.retry_mode))return s.retry_mode
 return s.retries===false||s.retry_limit===0?'off':'limited'
}
export function retrySummary(value:unknown){
 const s=row(value),mode=effective(s)
 if(mode!=='limited')return t(modes[mode])
 const n=limit(s.retry_limit)??5
 return locale()==='en'?'Up to '+n+(n===1?' retry':' retries'):'最多重试 '+n+' 次'
}
function follow(layer:Layer,base:Data){
 const label=layer==='site'?t('沿用默认'):t('跟随站点')
 return Object.keys(base).length?label+' · '+retrySummary(base):label
}
function currentMode(layer:Layer,saved:Data){
 if(layer==='process'||saved.retry_mode!==undefined||saved.retries!==undefined||saved.retry_limit!==undefined)
  return effective(saved)
 return ''
}
export function retryFields(layer:Layer,inherited?:unknown,overrides?:unknown){
 const base=row(inherited),saved=row(overrides),mode=currentMode(layer,saved)
 const process=layer==='process'
 const n=limit(saved.retry_limit),fallback=limit(base.retry_limit)??5
 const followOption=process?'':'<option value="">'+e(follow(layer,base))+'</option>'
 // The selector is independent of the Relay compaction toggle. Only finite
 // retries have a numeric input, and disabled values never override a site.
 return '<div data-retry-settings="'+layer+'"><div class="grid"><label>'+t('自动重试')+
  '<select name="'+(process?'retry_mode':'continuity_retry_mode')+'">'+followOption+
  Object.entries(modes).map(([key,label])=>'<option value="'+key+'"'+(mode===key?' selected':'')+'>'+t(label)+'</option>').join('')+
  '</select></label><label data-retry-limit'+(mode==='limited'?'':' hidden')+'>'+t('最多重试次数')+
  '<input name="retry_limit" type="number" min="1" max="100" step="1" value="'+(n??'')+'" placeholder="'+fallback+'"'+
  (mode==='limited'?'':' disabled')+'></label></div>'+
  (!process&&n?'<input type="hidden" name="saved_retry_limit" value="'+n+'">':'')+
  '<small data-retry-note'+((mode||effective(base))==='continuous'?'':' hidden')+'>'+
  t('遇到临时错误时，每轮重试 5 次，直到成功或手动停止。每次重试都可能消耗额度。')+'</small>'+
  (process?'<small>'+t('下一次模型请求生效。')+'</small>':'')+'</div>'
}
export function updateRetryFields(parent:HTMLElement,inherited?:unknown){
 const root=parent.querySelector<HTMLElement>('[data-retry-settings]')
 if(!root)return
 const layer=root.dataset.retrySettings as Layer,base=row(inherited)
 const select=root.querySelector('select')!,input=root.querySelector('input')!
 if(layer!=='process')select.options[0].textContent=follow(layer,base)
 input.placeholder=String(limit(base.retry_limit)??5)
 const sync=()=>{
  const finite=select.value==='limited'
  root.querySelector<HTMLElement>('[data-retry-limit]')!.hidden=input.disabled=!finite
  root.querySelector<HTMLElement>('[data-retry-note]')!.hidden=(select.value||effective(base))!=='continuous'
 }
 select.onchange=sync
 sync()
}
export function readRetryFields(fields:Record<string,string>):RetrySettings{
 const mode=fields.continuity_retry_mode??fields.retry_mode
 const value:RetrySettings={}
 if(mode==='')return value
 if(mode!==undefined){
  if(!validMode(mode))throw Error(t('请选择重试方式'))
  value.retry_mode=mode
  if(mode!=='limited'){
   const retained=limit(Number(fields.saved_retry_limit))
   return retained?{...value,retry_limit:retained}:value
  }
 }else if(fields.continuity_retries){
  // Existing drafts created with the old switch still use retries + count.
  if(!['on','off'].includes(fields.continuity_retries))throw Error(t('请选择重试方式'))
  value.retries=fields.continuity_retries==='on'
 }
 const raw=fields.retry_limit?.trim()
 if(raw){
  const n=Number(raw)
  if(!limit(n)&&!(mode===undefined&&n===0))throw Error(t('重试次数请填 1 至 100 之间的整数'))
  value.retry_limit=n
 }
 return value
}
