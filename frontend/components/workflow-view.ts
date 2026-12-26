import {t,locale} from './i18n.js'
import {escapeHTML as escape} from './readable.js'
import type {Detail} from './protocol.js'
type Launch={persistent?:boolean|{stages:string[],max_advances:number},model?:string,effort?:string,token_budget?:number}

export function persistentOptions(){
  let selected:boolean|undefined
  let enabled=false,model='',effort='',stages='',limit='20',budget='',opened=false
  const field=<T extends HTMLElement>(root:HTMLElement,id:string)=>root.querySelector<T>('#'+id)!
  function mount(root:HTMLElement,defaultEnabled=false){
    enabled=selected??defaultEnabled
    const toggle=field<HTMLInputElement>(root,'persistentTask')
    if(!toggle)return
    const advanced=field<HTMLDetailsElement>(root,'persistentOptions')
    const show=()=>{
      advanced.hidden=!enabled
      advanced.open=enabled&&opened
    }
    toggle.checked=enabled
    toggle.onchange=()=>{selected=enabled=toggle.checked;show()}
    advanced.ontoggle=()=>{if(enabled)opened=advanced.open}
    function bind(id:string,value:string,set:(v:string)=>void){
      const el=field<HTMLInputElement>(root,id)
      el.value=value
      el.oninput=()=>set(el.value)
    }
    bind('persistentModel',model,v=>model=v)
    bind('persistentEffort',effort,v=>effort=v)
    bind('persistentStages',stages,v=>stages=v)
    bind('persistentLimit',limit,v=>limit=v)
    bind('persistentBudget',budget,v=>budget=v)
    show()
  }
  function values():Launch{
    if(!enabled)return selected===false?{persistent:false}:{}
    const steps=stages.split(/\r?\n/).map(v=>v.trim()).filter(Boolean)
    const count=Number(limit||20),tokens=Number(budget||0)
    if(steps.length>50||steps.some(x=>x.length>6000)||!Number.isInteger(count)||count<1||count>500||count<steps.length)
      throw Error(t('请核对阶段和自动接续次数'))
    if(!Number.isInteger(tokens)||tokens<0||tokens>1000000000)throw Error(t('请核对 Token 提醒值'))
    return {persistent:{stages:steps,max_advances:count},model:model.trim()||undefined,
      effort:effort.trim()||undefined,token_budget:tokens||undefined}
  }
  return {mount,values,clear:()=>{stages='';enabled=false;selected=undefined;opened=false;model='';effort='';budget='';limit='20'}}
}
export const persistentMarkup=()=>`
  <div class="persistentOptions">
   <label class="persistentChoice"><input type="checkbox" id="persistentTask">持久开发</label>
   <details hidden id="persistentOptions"><summary>阶段与提醒</summary>
    <p>达到 Token 提醒值仍可继续。自动接续次数单独计算。需要自动开始或逐条确认命令的工作区。</p>
    <div class="persistentFields">
     <label>模型<input id="persistentModel" maxlength="96" placeholder="沿用项目设置"></label>
     <label>推理强度<input id="persistentEffort" maxlength="64" placeholder="沿用项目设置"></label>
     <label>最多自动接续次数<input type="number" id="persistentLimit" min="1" max="500"></label>
     <label>Token 提醒<input type="number" id="persistentBudget" min="1" max="1000000000" placeholder="可选"></label>
    </div>
    <label>后续阶段<textarea id="persistentStages" rows="2" maxlength="50000" placeholder="可选，每行一个阶段"></textarea></label>
   </details>
  </div>`
export function stagingBanner(d:Detail){
  const p=d.staging
  if(!p||!p.total_bytes||p.bytes>=p.total_bytes)return ''
  const en=locale()==='en'
  const eta=p.remaining_ms?' · '+(en?'~':'约剩 ')+Math.ceil(p.remaining_ms/1000)+(en?'s':' 秒'):''
  return '<div class="copyActivity"><span>'+escape((en?'Loading isolated copy':'正在载入隔离副本')+' · '+
    Math.floor(100*p.bytes/p.total_bytes)+'%'+eta)+'</span><progress value="'+p.bytes+'" max="'+p.total_bytes+'"></progress></div>'
}
