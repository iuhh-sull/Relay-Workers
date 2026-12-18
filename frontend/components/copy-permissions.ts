import {t} from './i18n.js'

// One preset for a single task or a saved workspace. Only a workspace can
// authorize future automatic starts. Selecting a preset never submits a form.
export const copyPresetLabel='副本内全开 · 含搜索'
export const copyPresetHelp='读写隔离副本、直接运行命令并公开搜索。搜索词会发给所选站点。'
export const copyPresetMarkup=(id:string)=>`<div class="wrap">
  <button type="button" id="${id}" aria-pressed="false" aria-describedby="${id}Info">${copyPresetLabel}</button>
  <small id="${id}Info">${copyPresetHelp}</small></div>`

export function showCopyPreset(button:HTMLButtonElement,active:boolean,allowed:boolean){
  button.disabled=!allowed
  button.setAttribute('aria-pressed',String(active&&allowed))
  button.classList.toggle('primary',active&&allowed)
  button.textContent=t(active&&allowed?'副本内全开 · 已选':copyPresetLabel)
  button.nextElementSibling!.textContent=t(allowed?copyPresetHelp:'助手权限或当前角色不允许全开，可按下方设置使用。')
}

export function selectFullCopy(form:HTMLFormElement){
  const get=<T extends HTMLInputElement|HTMLSelectElement>(name:string)=>form.elements.namedItem(name) as T|null
  const access=get<HTMLSelectElement>('access'),search=get<HTMLInputElement>('public_search')
  const review=get<HTMLInputElement>('command_review'),inline=get<HTMLInputElement>('inline_preview')
  if(!access||!search||search.disabled||!review||![...access.options].some(o=>o.value==='exec'&&!o.disabled))return false
  access.value='exec'
  review.checked=false
  search.checked=true
  if(inline&&!get<HTMLInputElement>('scheduled')?.checked)inline.checked=true
  access.dispatchEvent(new Event('change',{bubbles:true}))
  return true
}
