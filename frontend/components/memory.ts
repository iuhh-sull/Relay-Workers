import {editMemory,readMemoryPage} from './task-memory.js'
import {action,isRecord,type Data,type Detail} from './protocol.js'
import {blank,btn,e,pairs,pre,structured} from './view.js'

type Fields=Record<string,string>
type Dialog=(title:string,html:string,button?:string,submit?:(fields:Fields)=>Promise<void>|void)=>void
const localTime=(n:unknown)=>new Date(Number(n)).toLocaleString('zh-CN',{hour12:false})
const bytes=(n:unknown)=>Number.isSafeInteger(n)?Number(n).toLocaleString('zh-CN')+' 字节':'—'
const validCount=(n:unknown)=>Number.isSafeInteger(n)&&Number(n)>=0
const scopeFields=(assistant:string)=>`<div class="grid">
  <label>助手编号<input name="assistant_id" maxlength="128" value="${e(assistant)}"></label>
  <label>项目编号<input name="project_id" maxlength="128"></label></div>`
function scope(v:Fields) {
  return Object.fromEntries(['assistant_id','project_id','job_id'].flatMap(k=>v[k]?.trim()?[[k,v[k].trim()]]:[]))
}

export function cleanupFilter(v:Fields) {
  const fields:Data=scope({assistant_id:v.assistant_id,project_id:v.project_id})
  for(const k of ['since','until'])if(v[k]){
    const timestamp=new Date(v[k]).getTime()
    if(!validCount(timestamp))throw Error('请检查更新时间')
    fields[k]=timestamp
  }
  if(!Object.keys(fields).length)throw Error('请至少指定助手、项目或更新时间范围')
  if(Number(fields.since)>Number(fields.until))throw Error('开始时间不能晚于结束时间')
  return {...fields,mode:v.mode==='history'?'history':'expired'}
}

export function checkedPreview(request:Data,response:Data) {
  const f=response.filter
  if(!isRecord(f)||!response.token||typeof response.token!=='string'||!validCount(response.expires_at)||
     !validCount(response.count)||!validCount(response.bytes)||!validCount(response.protected_count))
    throw Error('清理预览不完整，请重新读取')
  for(const k of ['mode','assistant_id','project_id','since','until']){
    if((k==='mode'?f[k]??'expired':f[k])!==request[k])throw Error('清理范围已变化，请重新预览')
  }
  if(Number(response.expires_at)<=Date.now())throw Error('清理预览已过期，请重新预览')
  return f
}

export async function localMemory(op:string,assistant:string,dialog:Dialog,d?:Detail,refresh?:()=>void){
  if(op==='assistantMemory')return layerMemory({assistant_id:assistant},dialog)
  if(op==='projectMemory')return dialog('选择项目记忆',
    `<label>本地项目编号<input name="project_id" maxlength="128" required value="${e(d?.project)}"></label>
     <p>只打开这个项目独立保存的记忆，不同时选取助手或任务。编号须与原始记录一致。</p>`,
    '查看项目记忆',v=>{
      const project_id=v.project_id.trim()
      if(!project_id)throw Error('请填写项目编号')
      return layerMemory({project_id},dialog)
    })
  if(op==='retrieve'){
    dialog('本地分层检索',scopeFields(assistant)+
      (d?`<label>任务编号<input name="job_id" value="${e(d.job_id)}"></label>`:'')+
      `<label>关键词<input name="query" maxlength="512"></label>
       <label>标签，以逗号分隔<input name="tags" maxlength="512"></label>
       <label>关联文件<input name="file" maxlength="200"></label>
       <label>最多显示条数<input type="number" name="limit" min="1" max="200" value="50" required></label>
       <p>按填写的归属检索本地记忆，清空字段可排除对应层级。</p>`,'检索',async v=>{
      const selected=scope(v)
      if(!Object.keys(selected).length)throw Error('请至少选择一层记忆')
      const results=await action('local_memory',{op:'retrieve',...selected,query:v.query.trim()||undefined,
        tags:v.tags.split(/[,，]/).map(t=>t.trim()).filter(Boolean),file:v.file.trim()||undefined,limit:Number(v.limit)})
      if(!Array.isArray(results.items))throw Error('检索回执不完整')
      const byId=new Map(results.items.filter(isRecord).map(m=>[m.id,m.text]))
      const resolve=(id:unknown)=>byId.get(id)??id
      const conflicts=Array.isArray(results.conflicts)?results.conflicts.filter(isRecord):[]
      const conflictView=conflicts.map(c=>`<section class="alert"><strong>记忆冲突 · ${e(c.topic)}</strong>
        <h3>当前优先内容</h3>${structured(resolve(c.winner))}
        <details><summary>其他记录 · ${Array.isArray(c.alternatives)?c.alternatives.length:0}</summary>${structured(Array.isArray(c.alternatives)?c.alternatives.map(resolve):[])}</details></section>`).join('')
      const priority=(n:unknown)=>({1:'用户最新明确要求',2:'用户固定约束',3:'任务执行或成果证据',4:'已确认技术决策',5:'未验证摘要',6:'其他记录'} as Record<number,string>)[Number(n)]??'未标注'
      dialog('本地检索结果',`<p>共 ${results.items.length} 条 · ${e(results.engine)} · 命中 ${e(results.total??results.items.length)} 条</p>`+conflictView+
        (results.items.filter(isRecord).map(m=>`<section class="entry">${pre(m.text)}
         ${pairs([['归属',[m.assistant_id,m.project_id,m.job_id].filter(Boolean).join(' · ')],['优先级',priority(m.priority)],['固定',m.pinned?'是':'否'],['可信度',m.confidence],['最近核验',m.verified_at?localTime(m.verified_at):'未知']])}
         <details><summary>来源与证据</summary>${structured(m)}</details></section>`).join('')||blank('暂无匹配记忆')))
    })
    return
  }
  if(op==='retention'){
    const usage=async(limit_bytes?:number)=>{
      const result=await action('local_retention',{op:'usage',limit_bytes})
      const warning=result.warning==='near'?'用量接近上限':result.warning==='limit'?'已达到用量上限':''
      dialog('本地记忆与存储',`${warning?`<p class="alert">${warning}</p>`:''}
        <div class="wrap">${btn('assistantMemory','助手记忆',assistant)}${btn('projectMemory','项目记忆')}</div>
        ${pairs([['SQLite 用量',bytes(result.bytes)],['当前参考上限',bytes(result.limit_bytes)],
          ['用量占比',typeof result.ratio==='number'?(result.ratio*100).toFixed(1)+'%':'—'],['全文索引',result.fts5?'FTS5':'词项索引']])}
        <label>本次计算的参考上限（字节）<input type="number" min="1" name="limit_bytes" value="${e(result.limit_bytes)}"></label>
        <p>只重新计算用量提醒。清理前需单独预览和确认。</p>
        <div class="wrap">${btn('retrieve','分层检索',assistant)}${btn('retentionPreview','选择清理范围',assistant)}</div>`,
        '重新计算',v=>usage(v.limit_bytes?Number(v.limit_bytes):undefined))
    }
    await usage()
    return
  }
  dialog('选择记忆清理范围',scopeFields(assistant)+`<div class="grid">
    <label>更新起点<input type="datetime-local" name="since"></label>
    <label>更新终点<input type="datetime-local" name="until"></label></div>
    <label>范围<select name="mode"><option value="expired">仅清理已过期记忆</option>
    <option value="history">清理历史记忆，可能包括未过期内容</option></select></label>
    <p>至少指定一个筛选条件。只填时间可能涉及多个助手或项目。预览不会删除数据。</p>`,'预览清理',async v=>{
    const fields=cleanupFilter(v)
    const result=await action('local_retention',{op:'preview',...fields})
    const filter=checkedPreview(fields,result)
    const info=pairs([['助手',filter.assistant_id??'不限'],['项目',filter.project_id??'不限'],
      ['更新起点',filter.since===undefined?'不限':localTime(filter.since)],['更新终点',filter.until===undefined?'不限':localTime(filter.until)],
      ['范围',filter.mode==='history'?'历史记忆，含未过期内容':'已过期记忆'],['待清理条数',result.count],
      ['涉及数据',bytes(result.bytes)],['受保护条数',result.protected_count],['预览有效至',localTime(result.expires_at)]])
    if(!result.count)return dialog('没有可清理的记忆',info)
    let sent=false
    dialog('核对记忆清理范围',info+`<p class="alert">删除后不可恢复。请核对范围和受保护条数。</p>
      <label class="ack"><input type="checkbox" name="ack" value="yes" required> 我已核对以上范围，确认删除列出的记忆</label>`,
      '确认删除 '+result.count+' 条记忆',async answer=>{
      if(answer.ack!=='yes'||sent)throw Error('请重新预览并确认')
      checkedPreview(fields,result)
      sent=true
      const receipt=await action('local_retention',{...filter,op:'confirm',token:result.token,confirm:true,operation_id:crypto.randomUUID()})
      if(!validCount(receipt.deleted)||!validCount(receipt.bytes))throw Error('缺少清理回执，请核对实际记录')
      dialog('清理回执',pairs([['已删除条数',receipt.deleted],['涉及数据',bytes(receipt.bytes)],['受保护条数',receipt.protected_count]]))
      refresh?.()
    })
  })
}

// The callbacks belong to this dialog only. Closing it discards the memory
// records and version tokens without putting record bodies in button values.
const managers=new WeakMap<Element,(arg:string)=>Promise<void>>()
export async function manageMemory(arg:string){
  const page=document.querySelector('#modal[open] #layerMemoryList')
  const run=page&&managers.get(page)
  if(!run)throw Error('请重新打开本地记忆')
  await run(arg)
}
type Layer={assistant_id:string}|{project_id:string}
const manage=(label:string,arg:string,disabled='')=>btn('manageMemory',label,arg,'',disabled)
async function layerMemory(owner:Layer,dialog:Dialog,p:Data={},notice=''){
  const title='assistant_id' in owner?'助手记忆 · '+owner.assistant_id:'项目记忆 · '+owner.project_id
  const {query,offset,total,limit,snapshot,items}=await readMemoryPage(owner,p)
  const pager=total>limit?`<div class="wrap">${manage('上一页','prev',offset?'':'首页')} 第 ${offset/limit+1} / ${Math.ceil(total/limit)} 页
    ${manage('下一页','next',offset+limit<total?'':'末页')}</div>`:''
  const rows=items.map(m=>`<section class="entry"><small>${m.disabled?'已禁用':'已启用'}${m.pinned?' · 已固定':''} · 版本 ${m.version} · ${e(localTime(m.updated_at))}</small>
    ${pre(m.text)}<details><summary>来源与版本</summary>${structured(m)}</details>
    <div class="wrap">${manage('编辑','update:'+m.id)}${manage(m.pinned?'取消固定':'固定','pin:'+m.id)}
    ${manage(m.disabled?'启用':'禁用','disable:'+m.id)}${btn('manageMemory','删除','delete:'+m.id,'danger')}</div></section>`).join('')
  dialog(title,`<section id="layerMemoryList">${notice?`<p role="status">${e(notice)}</p>`:''}
    <p>仅管理这一归属的本地私有记忆，不含其他层级或组合范围。内容不会自动发给外部助手。</p>
    <div class="wrap">${manage('添加记忆','add')}${manage('刷新','refresh')}${query?manage('清除搜索','clear'):''}
      ${'project_id' in owner?btn('projectMemory','切换项目'):''}</div>
    <label>正文关键词<input name="query" maxlength="512" value="${e(query)}" placeholder="留空显示全部"></label>
    <small>${query?'搜索「'+e(query)+'」 · ':''}共 ${total} 条，含禁用记录</small>${pager}
    ${rows||blank(query?'没有匹配的记忆':'还没有记忆')}${items.length>5?pager:''}</section>`,
    '搜索',v=>layerMemory(owner,dialog,{query:v.query.trim()}))
  const panel=document.getElementById('layerMemoryList')!
  managers.set(panel,async arg=>{
    const [op,id]=arg.split(':')
    if(op==='clear'||op==='refresh')return layerMemory(owner,dialog,op==='clear'?{}:{query})
    if(op==='next'||op==='prev')return layerMemory(owner,dialog,{query,snapshot,offset:offset+(op==='next'?limit:-limit)})
    const item=items.find(m=>m.id===id)
    const locationHash=location.hash
    const check=()=>{if(location.hash!==locationHash)throw Error('页面已切换，请重新核对记忆归属')}
    editMemory(owner,op,item,dialog,check,async result=>{
      // Only a refresh follows the receipt. A failed refresh must not submit the write again.
      const note=result.deleted?'已删除所选记忆':'记忆已保存 · 版本 '+result.version
      dialog('记忆服务回执',`<p>${e(note)}</p>`)
      await layerMemory(owner,dialog,op==='add'?{}:{query},note)
    })
  })
}
