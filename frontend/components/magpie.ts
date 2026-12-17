import {action,isRecord,type Data} from './protocol.js'
import {t} from './i18n.js'
import {e} from './view.js'

const status:Record<string,string>={
 idle:'还未检查，下次启动 Relay 时会自动检查。',
 starting:'正在检查本机网关…',
 paused:'站点已暂停，恢复后可重试。',
 disabled:'已关闭联动。正在运行的网关将保持运行。',
 listening:'本机端口已在监听。可用「测试目录连通」核对模型。',
 unknown:'无法确认端口状态。请检查网关地址和端口。',
 missing:'找不到 Magpie。请安装官方 Windows 版或将它加入 PATH。',
 unverified:'未识别到 yetone 的 Magpie 网关，未启动同名程序。',
 unsupported:'自动启动支持 Windows。请先打开本机 Magpie。',
 unavailable:'网关端口尚未就绪。请核对 Magpie 端口后重试。',
 failed:'网关未能启动。请检查 Magpie 是否能单独打开。'
}
function summary(info:Data){
 const checked=typeof info.checked_at==='number'?new Date(info.checked_at).toLocaleTimeString()+' · ':''
 return checked+t(status[String(info.status)]??status.idle)
}
export function magpieCard(row:Data){
 if(!isRecord(row.magpie))return ''
 const {enabled,status}=row.magpie
 return `<div data-magpie-site="${e(row.provider)}" data-checking="${status==='starting'}">
  <div class="wrap">
   <label class="ack"><input type="checkbox" data-magpie-toggle ${enabled?'checked':''}>随 Relay 启动 Magpie</label>
   <button type="button" data-magpie-retry ${!enabled||status==='paused'?'hidden':''}>检查并启动</button>
  </div>
  <small role="status">${e(summary(row.magpie))}</small>
 </div>`
}

// The local site API never accepts a command, executable or path. The card
// asks about the saved binding and can be closed while Relay is checking it.
export function wireMagpieCards(hash:unknown,startNow=false){
 const fields=globalThis.document?.getElementById('fields')
 if(!fields||typeof hash!=='string')return
 let current=hash
 for(const card of fields.querySelectorAll<HTMLElement>('[data-magpie-site]')){
  const provider=card.dataset.magpieSite!
  const toggle=card.querySelector<HTMLInputElement>('[data-magpie-toggle]')!
  const retry=card.querySelector<HTMLButtonElement>('[data-magpie-retry]')!
  const message=card.querySelector<HTMLElement>('[role=status]')!
  let serial=0
  async function apply(op:'toggle'|'retry'|'refresh'){
   const ticket=++serial
   let saved=false
   if(op!=='refresh'){
    toggle.disabled=retry.disabled=true
    message.textContent=t(status.starting)
   }
   try{
    if(op==='toggle'){
     const operation_id=crypto.randomUUID()
     const receipt=await action('local_sites',{op:'magpie',provider,enabled:toggle.checked,expected_hash:current,operation_id})
     if(receipt.operation_id!==operation_id||receipt.provider!==provider||typeof receipt.registry_hash!=='string'||!isRecord(receipt.magpie))throw Error()
     current=receipt.registry_hash
     saved=true
     retry.hidden=!receipt.enabled||receipt.magpie?.status==='paused'
    }
    if(op==='retry'||op==='toggle'&&!retry.hidden){
     const result=await action('local_magpie',{provider,expected_hash:current})
     if(!result.ok||result.provider!==provider)throw Error()
    }
    if(!card.isConnected||ticket!==serial)return
    const list=await action('local_sites',{op:'list'})
    if(!card.isConnected||ticket!==serial)return
    if(list.registry_hash!==current)throw Error()
    const info=Array.isArray(list.sites)&&list.sites.find((v:Data)=>v.provider===provider)?.magpie
    if(!isRecord(info))throw Error()
    toggle.checked=!!info.enabled
    retry.hidden=!info.enabled||info.status==='paused'
    message.textContent=summary(info)
    if(info.status==='starting')setTimeout(()=>{
     if(card.isConnected&&serial===ticket)void apply('refresh')
    },900)
   }catch{
    if(ticket!==serial)return
    message.textContent=t('联动状态已变化，请重新打开站点与限额。')
    if(op==='toggle'&&!saved)toggle.checked=!toggle.checked
   }finally{
    if(ticket===serial)toggle.disabled=retry.disabled=false
   }
  }
  toggle.onchange=()=>void apply('toggle')
  retry.onclick=()=>void apply('retry')
  if(startNow&&!retry.hidden)void apply('retry')
  else if(card.dataset.checking==='true')void apply('refresh')
 }
}
