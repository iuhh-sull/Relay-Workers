import {action,isRecord,type Data,type Detail} from './protocol.js'
import {btn,blank,e,pre,structured} from './view.js'

type Dialog=(title:string,html:string,button?:string,submit?:(fields:Record<string,string>)=>Promise<void>)=>void
export type Owner={job_id:string}|{assistant_id:string}|{project_id:string}
type Page=Data&{items:Data[],job_id?:string,offset:number,total:number,limit:number,query:string,snapshot:Data,export:boolean}
const integer=(x:unknown):x is number=>Number.isSafeInteger(x)&&Number(x)>=0
const uuid=(x:unknown):x is string=>typeof x==='string'&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(x)
const time=(n:unknown)=>integer(n)?new Date(n).toLocaleString('zh-CN',{hour12:false}):'未知'
const button=(label:string,arg:string,disabled='')=>btn('taskMemory',label,arg,'',disabled)
const confidence=(m:Data)=>m.confidence==='evidence'?'已关联证据':m.confidence==='confirmed'?
  m.basis==='instruction'?'已确认指令':'已确认决定':'未核验'

export async function readMemoryPage(owner:Owner,p:Data={},download=false):Promise<Page>{
  const belongs=(m:Data)=>['job_id','assistant_id','project_id'].every(k=>m[k]===(owner as Data)[k])
  const op='job_id' in owner?'task_page':'assistant_id' in owner?'assistant_page':'project_page'
  const {offset=0,query='',snapshot}=p,limit=50
  const result=await action('local_memory',{op,...owner,query,offset,limit,export:op==='task_page'?download:undefined,snapshot})
  const s=result.snapshot
  if(!belongs(result)||result.export!==download||result.query!==query||result.limit!==limit||
     result.offset!==offset||!integer(offset)||!integer(result.total)||result.total<offset||
     !isRecord(s)||!integer(s.ceiling)||typeof s.revision!=='string'||!/^[0-9a-f]{64}$/.test(s.revision)||
     snapshot&&(!isRecord(snapshot)||s.ceiling!==snapshot.ceiling||s.revision!==snapshot.revision)||
     !Array.isArray(result.items)||result.items.length!==Math.min(limit,result.total-offset)||
     !result.items.every(m=>isRecord(m)&&uuid(m.id)&&typeof m.text==='string'&&(download?
       Object.keys(m).every(k=>['id','text','kind','tags','created_at','updated_at'].includes(k))&&
       typeof m.kind==='string'&&Array.isArray(m.tags)&&m.tags.every(t=>typeof t==='string')&&
       integer(m.created_at)&&integer(m.updated_at):
       belongs(m)&&integer(m.version)&&m.version>0))||
     new Set(result.items.map(m=>m.id)).size!==result.items.length)
    throw Error('记忆分页与当前归属或版本不符，请刷新')
  return result as Page
}
export const readTaskMemory=(d:Detail,page?:Data)=>readMemoryPage({job_id:d.job_id},page)

export function taskMemoryPane(data?:Data,error=''){
  const header='<div class="row"><h2>任务记忆</h2>'+btn('read','刷新')+'</div>'
  if(!data||error)return header+blank(error||'正在读取…')
  const {offset,total,limit,query,items}=data as Page
  const pager=total>limit?`<div class="wrap">${button('上一页','prev',offset?'':'已到首页')}
    <span>第 ${offset/limit+1} / ${Math.ceil(total/limit)} 页</span>
    ${button('下一页','next',offset+limit<total?'':'已到末页')}</div>`:''
  return header+`<div class="wrap">${button('添加记忆','add')}${button('搜索任务记忆','search')}
    ${btn('assistantMemory','助手记忆')}${btn('projectMemory','项目记忆')}${btn('retrieve','分层检索')}${btn('retention','存储与清理')}${button('脱敏导出','export')}</div>
    <p>${query?'搜索「'+e(query)+'」 '+button('清除搜索','clear'):'本任务私有记忆'} · 共 ${total} 条</p>
    <small>列表包含已禁用的记忆。翻页期间新加入的内容可在刷新后查看。</small>${pager}`+
    (items.map(m=>`<section class="entry"><small>${m.disabled?'已禁用 · ':''}${m.pinned?'已固定 · ':''}${confidence(m)} · 更新于 ${e(time(m.updated_at))}</small>
      ${pre(m.text)}<details><summary>来源与版本</summary>${structured(m)}</details><div class="wrap">
      ${button('编辑','update:'+m.id)}${button('本人核验','verify:'+m.id,m.disabled?'请先启用记忆':'')}
      ${button(m.pinned?'取消固定':'固定','pin:'+m.id)}${button(m.disabled?'启用':'禁用','disable:'+m.id)}
      ${btn('taskMemory','删除','delete:'+m.id,'danger')}</div></section>`).join('')||blank(query?'没有匹配的任务记忆':'还没有任务记忆'))+
    (items.length>5?pager:'')
}

// Collect only the redacted projection returned by the local service. Don't
// download a partial file if a later page, or the final version check, fails.
export async function collectMemoryExport(job_id:string,preview:Page,check:()=>void){
  if(!preview.export||preview.job_id!==job_id||preview.offset!==0||!preview.total)throw Error('请重新预览记忆')
  const blobs:BlobPart[]=['{"items":[\n'],ids=new Set<string>()
  const request=async(offset:number)=>{
    check()
    const page=await readMemoryPage({job_id},{offset,snapshot:preview.snapshot},true)
    check()
    if(page.total!==preview.total)throw Error('可导出记忆数量已变化，请重新预览')
    return page
  }
  while(ids.size<preview.total){
    const page=await request(ids.size)
    for(const item of page.items){
      if(!uuid(item.id)||ids.has(item.id))throw Error('记忆编号重复，请重新预览')
      ids.add(item.id)
    }
    blobs.push(new Blob([page.offset?',\n':'',page.items.map(item=>JSON.stringify(item)).join(',\n')]))
  }
  await request(ids.size)
  return new Blob([...blobs,'\n]}\n'],{type:'application/json;charset=utf-8'})
}

async function exportDialog(job:string,dialog:Dialog,check:()=>void){
  const preview=await readMemoryPage({job_id:job},{},true)
  check()
  if(!preview.total)return dialog('脱敏导出',blank('本任务没有已启用且未过期的记忆。'))
  dialog('核对脱敏导出',`<p>仅导出当前任务的 ${preview.total} 条有效记忆。下载范围为全部页面，与当前搜索无关。</p>
    <p>已排除禁用和过期内容。文件含脱敏正文、标签、编号、类型与时间。下载后请妥善保管，分享前仍需自行核对。</p>
    <h3>前 ${Math.min(3,preview.total)} 条预览</h3>${preview.items.slice(0,3).map(m=>pre(m.text)).join('')}`,
    '下载 JSON',async()=>{
      const blob=await collectMemoryExport(job,preview,check)
      check()
      const link=document.createElement('a'),url=URL.createObjectURL(blob)
      link.href=url
      link.download='memory-'+job.slice(0,8)+'.json'
      try{link.click()}finally{window.setTimeout(()=>URL.revokeObjectURL(url),30000)}
    })
}

async function verification(job_id:string,m:Data,before:string|undefined,dialog:Dialog,check:()=>void,refresh:()=>Promise<void>){
  const stamp={job_id,id:m.id,expected_version:m.version}
  const choices=await action('local_memory',{...stamp,op:'task_sources',before:before?Number(before):undefined})
  check()
  if(choices.job_id!==job_id||choices.id!==m.id||choices.version!==m.version||!Array.isArray(choices.items)||
     !choices.items.every(f=>isRecord(f)&&uuid(f.id)&&integer(f.event)&&['artifact','execution'].includes(String(f.kind))))
    throw Error('记忆证据与当前版本不符')
  const sources:Data[]=choices.items
  const source=(f:Data)=>f.kind==='artifact'?'文件 '+f.file+' · SHA-256 '+f.sha256+(Number(f.count)>1?' 等 '+f.count+' 份':''):
    '执行 '+f.execution_id+' · 退出码 '+f.code
  const options=sources.map(f=>`<label class="ack"><input type="radio" name="basis" value="${e(f.id)}" required>
    <span>事件 ${e(f.event)} · ${e(source(f))}</span></label>`).join('')
  dialog('本人核验记忆',pre(m.text)+`<p>当前为${confidence(m)}。核验会更新本次任务中的检索优先级。请选择一项。</p>
    <label class="ack"><input type="radio" name="basis" value="instruction" required>本人明确指令</label>
    <label class="ack"><input type="radio" name="basis" value="decision" required>已确认的技术决定</label>
    <label class="ack"><input type="radio" name="basis" value="summary" required>未核验摘要，撤回原核验与证据关联</label>
    <h3>关联本任务证据</h3><small>只列有摘要的成果和已结束的执行。退出码不代表验收结论。</small>
    ${options||blank('暂无可关联的记录')}
    <div class="wrap">${before?button('回到最新证据','verify:'+m.id):''}
    ${integer(choices.before)?button('更早证据','verify:'+m.id+':'+choices.before):''}</div>
    <label class="ack"><input type="checkbox" name="confirm" value="yes" required>我已核对记忆内容和所选依据</label>`,
    '保存核验',async v=>{
      check()
      const fact_id=sources.find(f=>f.id===v.basis)?.id
      if(v.confirm!=='yes'||!fact_id&&!['instruction','decision','summary'].includes(v.basis))throw Error('请核对依据并确认')
      const basis=fact_id?'fact':v.basis
      const result=await action('local_memory',{...stamp,op:'verify',basis,fact_id,confirm:true,operation_id:crypto.randomUUID()})
      check()
      if(result.id!==m.id||result.version!==Number(m.version)+1||
         result.confidence!==(fact_id?'evidence':basis==='summary'?'unverified':'confirmed'))throw Error('核验回执不符，请刷新核对')
      dialog('记忆核验回执',pre(m.text)+`<p>已保存 · ${confidence({...result,basis})} · 版本 ${result.version}</p>`)
      await refresh()
    })
}

export async function taskMemoryAction(d:Detail,arg:string,data:Data|undefined,dialog:Dialog,check:()=>void,load:(page?:Data)=>Promise<void>){
  check()
  if(!data||d.job_id!==data.job_id)throw Error('请重新读取任务记忆')
  const {items,offset,limit,snapshot,query}=data as Page
  const [op,id,before]=arg.split(':')
  const job_id=d.job_id
  if(op==='next'||op==='prev')return load({query,offset:offset+(op==='next'?limit:-limit),snapshot})
  if(op==='clear')return load()
  if(op==='search')return dialog('搜索任务记忆',`<label>关键词<input name="query" value="${e(query)}" maxlength="512"></label>
    <p>仅搜索当前任务的正文，含已禁用记忆。留空显示全部。</p>`,'搜索',async v=>{check();await load({query:v.query.trim()})})
  if(op==='export')return exportDialog(job_id,dialog,check)
  const item=items.find(m=>m.id===id)
  const refresh=()=>load({query})
  if(op==='verify'&&item&&!item.disabled)return verification(job_id,item,before,dialog,check,refresh)
  return editMemory({job_id},op,item,dialog,check,async result=>{
    dialog('记忆服务回执',structured(result))
    await (op==='add'?load():refresh())
  })
}

export function editMemory(owner:Owner,op:string,item:Data|undefined,dialog:Dialog,check:()=>void,saved:(result:Data)=>Promise<void>){
  const where='assistant_id' in owner?'助手 '+owner.assistant_id:'project_id' in owner?'项目 '+owner.project_id:'当前任务'
  const operation_id=crypto.randomUUID()
  const titles:Record<string,string>={add:'添加记忆',update:'编辑记忆',pin:item?.pinned?'取消固定':'固定',disable:item?.disabled?'启用':'禁用',delete:'删除记忆'}
  if(!Object.hasOwn(titles,op)||op!=='add'&&!item)throw Error('请刷新记忆列表')
  dialog(titles[op],(op==='add'||op==='update'?`<label>正文<textarea rows="5" name="text" required maxlength="16000">${e(item?.text)}</textarea></label>`:pre(item?.text))+
    '<p>本机私有记忆 · '+e(where)+'。'+(op==='update'?'保存编辑会撤回原核验与证据关联。':op==='delete'?'删除后不可恢复。':'')+'</p>',
    '确认',async v=>{
      check()
      const result=await action('worker_memory',{...owner,op,id:item?.id,text:v.text,expected_version:item?.version??0,
        operation_id,pinned:op==='pin'?!item?.pinned:undefined,disabled:op==='disable'?!item?.disabled:undefined})
      check()
      if(!uuid(result.id)||item&&result.id!==item.id||(op==='delete'?result.deleted!==true:result.version!==Number(item?.version??0)+1))
        throw Error('记忆回执不符，请刷新核对')
      await saved(result)
    })
}
