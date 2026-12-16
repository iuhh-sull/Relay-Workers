import {action,isRecord,validId,type Data,type Detail} from './protocol.js'
import {e,label,pairs,pre} from './view.js'

type Submit=(fields:Record<string,string>)=>Promise<void>|void
type Dialog=(title:string,html:string,button?:string,submit?:Submit)=>void
type Site={id:string,host:string,model:string,effort:string,differences?:string[]}
type Material={file:string,bytes:number,sha256:string,status:string,text?:string}
const bad=()=>{throw Error('接力信息与当前任务不匹配，请刷新后重新核对')}
const entries=(v:unknown):Data[]=>Array.isArray(v)&&v.every(isRecord)?v:bad()
const id=(v:unknown)=>typeof v==='string'&&validId(v)?v:bad()
const site=(v:unknown):Site=>{
  if(!isRecord(v)||typeof v.host!=='string'||!v.host||typeof v.model!=='string'||!v.model||
     typeof v.effort!=='string'||!v.effort||v.differences!==undefined&&
     (!Array.isArray(v.differences)||!v.differences.every(item=>typeof item==='string')))return bad()
  return {id:id(v.id),host:v.host,model:v.model,effort:v.effort,differences:v.differences}
}
const material=(v:Data):Material=>{
  if(typeof v.file!=='string'||!v.file||!Number.isSafeInteger(v.bytes)||Number(v.bytes)<0||
    typeof v.sha256!=='string'||!/^[a-f0-9]{64}$/.test(v.sha256)||
    !['input','added','modified'].includes(String(v.status)))return bad()
  return v as Material
}
const display=(s:Site)=>label(s.id)+' · '+s.host
const differences=(s:Site)=>(s.differences??[]).map(item=>`<p>${e(item)}</p>`).join('')
const history=(rows:Data[])=>`<details><summary>各站进度与用量 · ${rows.length} 个会话</summary>${rows.map(row=>{
  const usage=isRecord(row.usage)?row.usage:{}
  const files=Array.isArray(row.files)?row.files.filter(isRecord):[]
  return `<section class="entry"><strong>${e(label(String(row.provider)))} · ${e(label(String(row.status)))}</strong>
    ${pairs([['任务编号',row.job_id],['模型',row.model],['推理强度',row.effort],['已用 Token',usage.used],['已用轮数',usage.turns],['本地待发',row.pending]])}
    ${row.partial?'<p>中断时保存，成果待核对。</p>':''}${pre(row.answer)}
    ${files.map(f=>`<p>${e(f.file)} · ${e(label(String(f.status)))}</p>`).join('')}</section>`
}).join('')}</details>`

async function verifyFiles(files:Data[],selected:Material[]){
  if(files.length!==selected.length)bad()
  let total=0
  const html:string[]=[]
  for(const [i,v] of files.entries()){
    const item=material(v),known=selected[i]
    if(known.file!==item.file||known.sha256!==item.sha256||known.bytes!==item.bytes||
       known.status!==item.status||typeof item.text!=='string'||(total+=item.bytes)>96000)bad()
    const bytes=new TextEncoder().encode(item.text)
    const sha=await crypto.subtle.digest('SHA-256',bytes)
    if(bytes.length!==item.bytes||Array.from(new Uint8Array(sha),n=>n.toString(16).padStart(2,'0')).join('')!==item.sha256)
      throw Error('文件预览与已选清单不一致，请重新读取材料')
    html.push(`<details class="entry" open><summary>${e(item.file)} · ${item.bytes} 字节</summary>
      <small>SHA-256 · ${e(item.sha256)}</small>${pre(item.text||'（空文件）')}</details>`)
  }
  return html.join('')
}

export async function transferDialog(d:Detail,dialog:Dialog,openJob:(id:string)=>void,refresh:()=>void){
  const job_id=d.job_id
  const call=(op:string,params:Data={})=>action('local_transfer',{job_id,op,...params})
  const list=await call('list')
  const source=site(list.source)
  if(list.job_id!==job_id||source.id!==d.provider||list.version!==d.event||!Number.isSafeInteger(d.event))bad()
  const candidates=entries(list.candidates).map(site)
  const materials=entries(list.materials).map(material)
  const header=pairs([['原站',display(source)],['模型',source.model],['推理强度',label(source.effort)],['任务编号',job_id]])+
    history(entries(list.history))
  if(list.blocked||!candidates.length){
    const next=isRecord(list.handoff)?id(list.handoff.id):undefined
    return dialog('接力进度',header+`<p class="alert">${e(list.blocked||'未选择可用的备用站点。')}</p>`,
      next?'查看后续会话':undefined,next?()=>openJob(next):undefined)
  }
  if(new Set(candidates.map(s=>s.id)).size!==candidates.length||candidates.some(s=>s.id===source.id)||
    new Set(materials.map(f=>f.file)).size!==materials.length)bad()
  dialog('选择接力站点与材料',header+`
    <p>在本地预览。关闭即可留在原站。不会转发对话、待发消息或故障日志。</p>
    <label>目标站<select name="target" required><option value="">请选择目标站</option>
      ${candidates.map(s=>`<option value="${e(s.id)}">${e(display(s))}</option>`).join('')}</select></label>
    ${candidates.map(s=>`<details><summary>${e(label(s.id))} · ${e(s.model)} · ${e(label(s.effort))}</summary>${differences(s)}</details>`).join('')}
    <label>进度说明（可选）<textarea name="note" maxlength="4000" rows="3" placeholder="写明已核实的成果和待确认的步骤。"></textarea></label>
    <h3>可选文件 · ${materials.length}</h3>
    <p>${materials.length?'默认不带文件。可选至多 100 个文本文件，合计不超过 96,000 字节。':'本次只带任务要求和手写进度。'}</p>
    ${materials.map((f,i)=>`<label><span><input type="checkbox" name="file_${i}" value="yes"> ${e(f.file)}
      <small> · ${f.status==='input'?'原始副本':e(label(f.status))} · ${f.bytes} 字节</small></span></label>`).join('')}`,
  '预览发送范围',async fields=>{
    const dest=candidates.find(s=>s.id===fields.target)
    if(!dest)return bad()
    const selected=materials.filter((_,i)=>fields['file_'+i]==='yes')
    if(selected.length>100||selected.reduce((n,f)=>n+f.bytes,0)>96000)throw Error('所选文件过多或过大，请减少选择')
    const target=dest.id
    const preview=await call('preview',{target,files:selected.map(f=>f.file),note:fields.note??''})
    if(preview.job_id!==job_id||preview.version!==list.version||preview.target!==target||
       preview.host!==dest.host||preview.source_host!==source.host||
       preview.model!==dest.model||preview.effort!==dest.effort||!Number.isSafeInteger(preview.expires_at)||
       !Array.isArray(preview.differences)||!preview.differences.every(v=>typeof v==='string')||
       typeof preview.prompt!=='string'||!preview.prompt.trim())bad()
    const preview_id=id(preview.preview_id)
    const files=await verifyFiles(entries(preview.files),selected)
    const expiry=Number(preview.expires_at)
    const operation_id=crypto.randomUUID()
    let chosen:string|undefined
    dialog('本人核对接力范围',pairs([['原站',display(source)],['目标站',display(dest)],['模型',preview.model],
      ['推理强度',label(dest.effort)],['预览有效期至',new Date(expiry).toLocaleString('zh-CN',{hour12:false})]])+
      differences({...dest,differences:preview.differences as string[]})+`
      <h3>将交给目标站的任务要求</h3>${pre(preview.prompt)}
      <h3>所选文件 · ${selected.length}</h3>${files||'<p>不携带文件。</p>'}
      <p>确认后会创建待启动会话。在新会话再次确认启动前，目标站不会收到任务。</p>
      <label><span><input type="radio" required name="decision" value="reject"> 拒绝本次接力，留在原站</span></label>
      <label><span><input type="radio" required name="decision" value="confirm"> 确认以上范围，仅交给 ${e(display(dest))}</span></label>`,
    '提交选择',async ({decision})=>{
      if(!['confirm','reject'].includes(decision)||chosen&&decision!==chosen)
        throw Error('请核对本次选择，回执不明时请先刷新原任务')
      if(decision==='confirm'&&Date.now()>=expiry)throw Error('预览已过期，请重新选择接力范围')
      chosen=decision
      const receipt=await call(decision,{target,preview_id,operation_id,expected_version:preview.version})
      if(receipt.job_id!==job_id||receipt.operation_id!==operation_id||receipt.delivered!==false||
        receipt.version!==d.event+1)bad()
      if(decision==='reject'){
        if(receipt.status!=='rejected'||receipt.handoff!==undefined)bad()
        refresh()
        return dialog('已留在原站','<p>已拒绝本次接力。目标站没有收到任务或文件。</p>')
      }
      const next=receipt.handoff
      if(receipt.status!=='awaiting_confirmation'||!isRecord(next)||next.provider!==target||next.id===job_id)return bad()
      const child=id(next.id)
      refresh()
      openJob(child)
    })
  })
}
