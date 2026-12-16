import {action,isRecord,type Data,type Detail} from './protocol.js'
import {btn,e,date,pairs,structured,blank} from './view.js'

type Fields=Record<string,string>
type Dialog=(title:string,html:string,submit?:string,done?:(v:Fields)=>Promise<void>|void)=>void
const rows=(x:unknown):Data[]=>Array.isArray(x)?x.filter(isRecord):[]
const manifest=(x:Data)=>isRecord(x.manifest)?x.manifest:{}
const digest=(v:unknown)=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v)
const files=(d:Detail)=>d.files?.filter(f=>f.status!=='deleted'&&digest(f.sha256))??[]
const eligible=(d:Detail)=>!!d.project&&['answered','completed','sleeping'].includes(d.status)&&
  !d.partial_manifest&&!d.export_error&&d.artifacts_enabled&&!!files(d).length
export const findBuiltin=(data:Data,id:string)=>rows(data.builtins).find(b=>b.id===id&&manifest(b).id===id&&digest(b.digest))
const kind=(m:Data)=>m.kind==='hook'?'Hook':m.kind==='plugin'?'插件':'MCP'

export function toolChoices(data:Data,d?:Detail){
  const builtins=rows(data.builtins)
  if(!builtins.length)return ''
  const available=builtins.filter(b=>!rows(data.items).some(row=>row.digest===b.digest))
  return `<div class="wrap">${d?btn('toolHistory','查看本任务检查记录'):''}</div>
    ${available.length?`<details><summary>添加本机工具 · ${available.length} 项可选</summary>
    <p>只处理当前任务中的副本或回收记录。登记后默认停用，需单独核对项目和授权。</p>
    ${available.map(b=>`<section class="entry"><strong>${e(b.title)} · ${kind(manifest(b))}</strong><p>${e(manifest(b).description)}</p>
      ${btn('builtin','预览清单',String(b.id))}</section>`).join('')}</details>`:''}`
}
export function toolControls(b:Data,entry:Data,d?:Detail){
  if(b.digest!==entry.digest)return '<p class="alert">登记内容与此构建的内置工具不符。请在「添加本机工具」中核对更新。</p>'
  if(!entry.enabled)return '<p>启用后可以检查项目授权。</p>'
  const id=String(b.id),hook=manifest(b).kind==='hook'
  return `<p>${entry.loaded?'本进程已有成功回执。':'尚无本进程的有效回执。'}${hook?'获批后在每次完整回收时触发。':
    !d?'请在任务的扩展页选择回收文件。':!d.project?'本次任务没有项目编号。':
    !eligible(d)?'需等待完整答复和可取回的新增或修改文件。':'只读检查，结果保留在本机。'}</p>
    <div class="wrap">${btn('requestGrant','检查与申请授权',id)}
      ${d&&!hook&&eligible(d)?btn('toolRun',String(b.title),id,'primary'):''}</div>`
}

function report(v:unknown){
  if(!isRecord(v))return blank('暂时没有结果')
  if(v.ok!==true||!isRecord(v.value))return `<p class="alert">${e(v.reason||'没有有效检查结果')}</p>`
  const value=v.value
  const result:[string,unknown][]=[]
  const labels:Record<string,string>={format:'格式',bytes:'字节',lines:'文本行数',json:'JSON 语法',width:'宽度',height:'高度',
    glb_version:'GLB 版本',length_matches:'声明长度与文件一致',sha256:'文件 SHA-256',before_bytes:'起始字节',after_bytes:'回收字节',
    delta_bytes:'字节变化',added:'新增行',removed:'删除行',summary:'比对方式',files:'变更文件',skipped:'跳过的补丁',
    exclusions:'有未回收文件',test_exit_zero:'有正常退出证据',review_files:'需检查文件',review_tests:'需检查测试'}
  const describe:Record<string,string>={glb:'GLB 文件头',png:'PNG 文件头',text:'UTF-8 文本',binary:'二进制',valid:'通过',invalid:'未通过',
    limited:'行数或耗时超出本次比对上限',large:'大文件，仅统计大小和摘要'}
  for(const [key,x] of Object.entries(value))if(Object.hasOwn(labels,key))result.push([labels[key],
    typeof x==='boolean'?(x?'是':'否'):typeof x==='string'&&Object.hasOwn(describe,x)?describe[x]:x])
  return pairs(result)+'<details><summary>调用回执</summary>'+structured(v.receipt)+'</details>'
}

export async function toolHistory(d:Detail,dialog:Dialog){
  const result=await action('local_tools',{op:'history',job_id:d.job_id})
  if(result.job_id!==d.job_id||result.reply!==d.reply)throw Error('答复有变化，请刷新后重新查看')
  dialog('本机检查记录',`<p>只读记录，不会发送到模型或改变验收决定。</p>
    ${result.hook?'<h3>本轮回收提醒</h3>'+report(result.hook):''}
    <h3>最近 20 次文件检查</h3>${rows(result.items).map(item=>`<details class="entry">
      <summary>第 ${e(item.reply)} 份答复 · ${e(item.file)} · ${e(item.id)} · ${e(date(Number(item.at)))}</summary>
      ${report(item.result)}</details>`).join('')||blank('暂无文件检查记录')}`)
}
export function runTool(b:Data,entry:Data,d:Detail,dialog:Dialog,current:()=>void,refresh:()=>void){
  if(b.digest!==entry.digest||!entry.enabled||!eligible(d)||manifest(b).kind==='hook')throw Error('请重新核对任务文件和扩展')
  const available=files(d),title=String(b.title)
  dialog(title,`<p>${e(manifest(b).description)}</p>
    ${pairs([['任务',d.job_id],['答复',d.reply],['项目',d.project],['站点',d.provider]])}
    <label>选择一份文件<select name="file" required><option value="">请选择</option>
    ${available.map(f=>`<option value="${e(f.file)}">${e(f.file)} · ${e(f.bytes)} 字节</option>`).join('')}</select></label>`,'核对授权与文件',async values=>{
    current()
    const f=available.find(o=>o.file===values.file)
    if(!f)throw Error('请从当前回收清单选择文件')
    const selected={job_id:d.job_id,expected_version:d.event,reply:d.reply,id:b.id,file:f.file,sha256:f.sha256}
    const p=await action('local_tools',{op:'preview',...selected}).catch(err=>{
      refresh()
      throw err
    })
    current()
    if(p.job_id!==d.job_id||p.version!==d.event||p.id!==b.id||p.generation!==entry.generation||p.digest!==entry.digest||
       p.file!==f.file||p.sha256!==f.sha256||p.bytes!==f.bytes||p.reply!==d.reply||p.assistant_id!==(d.assistant_id??'default')||
       p.project!==d.project||p.provider!==d.provider||!digest(p.proof))throw Error('预览与当前选择不符，请刷新')
    const operation_id=crypto.randomUUID()
    dialog('确认本机检查',`<p>${e(manifest(b).description)}</p>${pairs([['项目',p.project],['本轮答复',p.reply],
      ['文件',p.file],['字节',p.bytes],['文件 SHA-256',p.sha256]])}`,'只读检查',async()=>{
      current()
      let receipt:Data
      try{receipt=await action('local_tools',{op:'run',...selected,operation_id,proof:p.proof})}
      catch(err){
        receipt=await action('local_tools',{op:'receipt',job_id:d.job_id,operation_id})
        if(receipt.state==='unknown')throw err
      }finally{
        // Revocation in another page can invalidate a receipt without changing the job.
        refresh()
      }
      if(receipt.job_id!==d.job_id||receipt.id!==b.id||receipt.operation_id!==operation_id||receipt.file!==f.file||
         receipt.reply!==p.reply||receipt.sha256!==f.sha256)throw Error('回执和操作不符，请核对本机记录')
      if(receipt.state==='complete'&&(!isRecord(receipt.result)||!isRecord(receipt.result.receipt)||
        receipt.result.receipt.digest!==entry.digest||receipt.result.receipt.generation!==entry.generation))
        throw Error('回执中的扩展版本不符')
      dialog(title+' · 第 '+p.reply+' 份答复',`<p>${e(f.file)}</p>${receipt.state==='checking'?
        blank('已收到操作，尚无结束回执。请检查本机记录。'):report(receipt.result)}`)
    })
  })
}
