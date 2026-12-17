import {action,isRecord,type Data} from './protocol.js'
import {btn,e,label} from './view.js'
import {t} from './i18n.js'

type Dialog=(title:string,html:string,caption?:string,submit?:(fields:Record<string,string>)=>Promise<void>)=>void
const names:Record<string,string>={text:'仅文字',read:'只读副本',write:'读写副本',exec:'副本内执行'}
const levels=Object.keys(names)
export function ceilingSummary(ceiling:unknown){
 const policy=isRecord(ceiling)?ceiling.policy:null
 if(!isRecord(policy))return '每单单独选择权限'
 const sites=Array.isArray(policy.providers)?policy.providers.map(id=>label(String(id))).join('、'):'每次选站'
 return '上限 · '+names[String(policy.max_access)]+' · '+(policy.public_search?'可选公开搜索':'关闭搜索')+' · '+sites+(policy.default_fallback?' · 新建时默认自动切站':'')
}

export async function ceilingDialog(dialog:Dialog,assistant_id:string,refresh:()=>void){
 const current=await action('local_assistant_ceiling',{op:'get',assistant_id})
 if(current.assistant_id!==assistant_id||!Number.isSafeInteger(current.version)||!Array.isArray(current.sites))
  throw Error('没有收到对应助手的上限设置')
 const p=isRecord(current.policy)?current.policy:{}
 const sites=current.sites.filter(isRecord)
 const bundles=Array.isArray(current.bundles)?current.bundles.filter((name):name is string=>typeof name==='string'):[]
 const allowed=Array.isArray(p.providers)?p.providers:[]
 const autoBundles=Array.isArray(p.auto_start_bundles)?p.auto_start_bundles:[]
 dialog('权限上限 · '+(assistant_id==='default'?'默认助手':assistant_id),`
  <p>先选这位助手可以做什么。想少打扰时，可允许它在指定项目里直接开始，其他项目仍会等你确认。</p>
  <label>本地最高权限<select name="max_access">${levels.map(level=>`<option value="${level}" ${level===p.max_access?'selected':''}>${names[level]}</option>`).join('')}</select></label>
  <label class="ack"><input type="checkbox" name="public_search" value="yes" ${p.public_search?'checked':''}>可按任务开放公开搜索</label>
  <label class="ack"><input type="checkbox" name="allow_whole_bundle" value="yes" ${p.allow_whole_bundle?'checked':''}>允许可信主进程交付整个材料包</label>
  <small>未勾选整包时，主进程需逐项列明所选文件。不会开放原项目目录。</small>
  <h3>允许的站点</h3>
  <p>勾选后只允许这些站点，接力候选也受限制。全不选时可在派单时选任一已配置站点。</p>
  ${sites.map((site,i)=>`<label class="ack"><input type="checkbox" name="site${i}" value="yes" ${allowed.includes(site.id)?'checked':''}>${e(label(String(site.id)))} · ${e(site.site)} · ${site.backend==='codex'?'交互确认':'自动执行'}${site.strict_destination?' · 严格去向':site.upstream_gateway?' · 聚合网关':''}</label>`).join('')}
  <h3>省一步 · 自动开始指定项目</h3>
  <p>Agent 可在勾选的项目包里直接开始任务。站点、权限和文件仍受上面限制。随时可取消。</p>
  ${bundles.length?bundles.map((name,i)=>`<label class="ack"><input type="checkbox" name="autoBundle${i}" value="yes" ${autoBundles.includes(name)?'checked':''}>${e(name)}</label>`).join(''):
   '<p>还没有固定副本。自动开始本机项目请到首页的「管理工作区」。</p>'}
  <label class="ack"><input type="checkbox" name="default_fallback" value="yes" ${p.default_fallback?'checked':''}>新建任务时默认开启自动切站</label>
  <small>请在上方勾选 2 至 8 个未开启严格去向的直连交互站点。工作台新建任务时将其预填为候选，仍可逐单关闭或缩小范围。旧任务和其他客户端不受此默认值影响。</small>
  <p>保存后，超出上限的在线任务会停止新的模型请求和输入。已发送的内容无法撤回，已交付的命令可能继续执行。需要立即停止时请取消对应任务。</p>
  ${current.policy?'<label class="ack"><input type="checkbox" name="reset" value="yes">清除额外上限，恢复逐单选择</label>':''}`,
  '保存上限',async fields=>{
   const providers=sites.flatMap((s,i)=>fields['site'+i]==='yes'?[s.id]:[])
   const auto_start_bundles=bundles.filter((_,i)=>fields['autoBundle'+i]==='yes')
   const policy=fields.reset==='yes'?null:{max_access:fields.max_access,public_search:fields.public_search==='yes',
    allow_whole_bundle:fields.allow_whole_bundle==='yes',...(fields.default_fallback==='yes'?{default_fallback:true}:{}),
    ...(auto_start_bundles.length?{auto_start_bundles}:{}),providers:providers.length?providers:null}
   const result=await action('local_assistant_ceiling',{op:'save',assistant_id,policy,
    operationId:crypto.randomUUID(),expectedVersion:current.version})
   if(result.assistant_id!==assistant_id||result.version!==Number(current.version)+1)throw Error('保存回执不匹配，请重新核对')
   refresh()
   dialog('已保存权限上限',`<p>${e(ceilingSummary(result))}</p>${btn('chatWith','开始对话',assistant_id,'primary')}`)
  })
}

// Switching assistants never grants an additional capability or silently moves
// a task to another site. A site is selected initially only when it is known.
export function applyCeiling(form:HTMLFormElement,assistant:Data,initial:boolean){
 const field=(k:string)=>form.elements.namedItem(k) as HTMLSelectElement
 const rule=isRecord(assistant.ceiling)&&isRecord(assistant.ceiling.policy)?assistant.ceiling.policy:undefined
 const sites=Array.isArray(rule?.providers)?rule.providers:null
 const provider=field('provider')
 for(const option of provider.options)option.disabled=!!sites&&!sites.includes(option.value)
 if(provider.selectedOptions[0]?.disabled){
  const first=[...provider.options].find(o=>!o.disabled)
  provider.value=initial&&first?first.value:''
 }
 const hint=form.querySelector<HTMLElement>('#ceilingHint')!
 const summary=ceilingSummary(assistant.ceiling)+(!provider.value?'。请另选允许的交互站点。':'')
 hint.textContent=t(summary)
 const search=form.elements.namedItem('public_search') as HTMLInputElement|null
 if(search){
  search.disabled=rule?.public_search===false
  if(search.disabled)search.checked=false
 }
 for(const option of field('access').options){
  option.toggleAttribute('data-above-limit',!!rule&&levels.indexOf(option.value)>levels.indexOf(String(rule.max_access)))
 }
 field('access').dispatchEvent(new Event('change'))
 return sites
}
