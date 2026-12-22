import {standardCapacity,largeCapacity,maxCapacity,sameCapacity,validCapacity,type ProjectCapacity} from '../../shared/project-capacity.js'
import {t} from './i18n.js'

export const capacityFields='<section class="workCapacity">'+
 '<label>副本容量<select id="workCapacity">'+
 '<option value="standard">标准 · 64 MiB</option>'+
 '<option value="large">大工程 · 16 GiB</option>'+
 '<option value="custom">自定义容量</option></select></label>'+
 '<small id="workLimits"></small>'+
 '<fieldset id="workCustom" hidden disabled>'+
 '<label>文件数量<input id="workCount" type="number" required min="1" max="'+maxCapacity.files+'"></label>'+
 '<label>单文件上限 (MiB)<input id="workSingle" type="number" required min="1" max="'+maxCapacity.file_mib+'"></label>'+
 '<label>总容量 (MiB)<input id="workTotal" type="number" required min="1" max="'+maxCapacity.total_mib+'"></label>'+
 '</fieldset><small id="workDiskHint" hidden>每个任务保存独立快照。大工程还会占用 WSL 临时磁盘，回收的变更文件仍限 500 项、单个 32 MiB、合计 64 MiB。</small></section>'

export function mountCapacity(root:HTMLElement,value:ProjectCapacity=standardCapacity,invalidate:()=>void){
 const mode=root.querySelector<HTMLSelectElement>('#workCapacity')!
 const custom=root.querySelector<HTMLFieldSetElement>('#workCustom')!
 const input=(id:string)=>root.querySelector<HTMLInputElement>('#work'+id)!
 const count=input('Count'),single=input('Single'),total=input('Total')
 const hint=root.querySelector<HTMLElement>('#workLimits')!
 const disk=root.querySelector<HTMLElement>('#workDiskHint')!
 const fill=(a:ProjectCapacity)=>{
  count.value=String(a.files)
  single.value=String(a.file_mib)
  total.value=String(a.total_mib)
 }
 mode.value=sameCapacity(value,standardCapacity)?'standard':sameCapacity(value,largeCapacity)?'large':'custom'
 fill(value)
 const read=()=>({files:count.valueAsNumber,file_mib:single.valueAsNumber,total_mib:total.valueAsNumber})
 function update(){
  const a=read()
  custom.hidden=custom.disabled=mode.value!=='custom'
  disk.hidden=mode.value==='standard'
  const unit=(n:number)=>n%1024===0?n/1024+' GiB':n+' MiB'
  hint.textContent=validCapacity(a)?[a.files+' '+t('个文件'),t('每个文件最多')+' '+unit(a.file_mib),
   t('总计最多')+' '+unit(a.total_mib)].join(' · '):t('请填写正整数，单文件上限不能超过总容量。')
 }
 mode.onchange=()=>{
  if(mode.value!=='custom')fill(mode.value==='large'?largeCapacity:standardCapacity)
  update()
  invalidate()
 }
 custom.oninput=()=>{update();invalidate()}
 update()
 return ()=>{
  const a=read()
  if(!validCapacity(a))throw Error(t('请填写正整数，单文件上限不能超过总容量。'))
  return a
 }
}
