import {action} from './protocol.js'
import {btn,e} from './view.js'
import {localize,t} from './i18n.js'

type Item={enabled:boolean,text:string}
type Documents={schema:'relay-instructions/1',agents:Item,skills:Item[]}
type Site={provider:string,destination:string,host?:string}
type Profile={assistant_id:string,version:number,documents:Documents,available:Site[],sites:Site[],ids:string[]}
type Dialog=(title:string,html:string,caption?:string,submit?:()=>Promise<void>)=>void

export function exportSelection(doc:Documents):Documents {
  return {schema:'relay-instructions/1',agents:{enabled:doc.agents.enabled,text:doc.agents.enabled?doc.agents.text:''},
    skills:doc.skills.filter(s=>s.enabled).map(({text})=>({text,enabled:true}))}
}

function download(name:string,documents:Documents){
  const link=document.createElement('a')
  link.href=URL.createObjectURL(new Blob([JSON.stringify(documents,null,2)+'\n'],{type:'application/json'}))
  link.download=name
  link.click()
  setTimeout(()=>URL.revokeObjectURL(link.href),2000)
}
const checked=(active:boolean)=>active?'checked':''
async function preview(documents:unknown){
  const answer=await action('local_instruction_profile',{op:'preview',documents})
  if(!Array.isArray(answer.ids)||!answer.documents)throw Error(t('导入内容无效'))
  return answer as Pick<Profile,'documents'|'ids'>
}
export async function instructionProfile(dialog:Dialog,assistant_id:string){
  const result=await action('local_instruction_profile',{op:'get',assistant_id}) as Profile
  if(result.assistant_id!==assistant_id||!result.documents||!Array.isArray(result.available))throw Error(t('未找到助手'))
  const {available,version}=result
  const title=t('技能与 AGENTS.md')+' · '+(assistant_id==='default'?t('默认助手'):assistant_id)
  dialog(title,`<div id="profileEditor">
    <div class="wrap">
      <button type="button" id="notesImport">导入说明或迁移包</button>
      <input hidden id="notesFiles" type="file" multiple accept=".md,.json">
      <button type="button" id="notesExport">导出已勾选内容</button>
    </div>
    <small>支持 AGENTS.md、独立 SKILL.md 和迁移包。迁移包只含勾选的正文，请妥善保管。</small>
    <p id="notesStatus" role="status"></p>
    <label><input id="agentsEnabled" type="checkbox">使用 AGENTS.md</label>
    <textarea aria-label="AGENTS.md" id="agentsBody" rows="5" maxlength="32768" placeholder="写下助手每次都要遵循的约定"></textarea>
    <div class="row"><h3>技能</h3><button type="button" id="notesAdd">＋ 添加技能</button></div>
    <small>已勾选的技能可在终端用 /skills 或 $ 调用。</small>
    <div id="profileSkills"></div>
    <h3>用于哪些站点</h3>
    <small>只用于所选站点的新交互任务。留空仅保存。跨站接力时不自动带入。</small>
    <div class="wrap">${available.map(({provider,host,destination},i)=>`<label><input type="checkbox" data-site="${i}"
     ${checked(result.sites.some(s=>s.provider===provider&&s.destination===destination))}>
      <span data-user-content>${e(provider)} · ${e(host)}</span></label>`).join('')}</div>
  </div>`, '保存设置',async()=>{
    if(busy)throw Error(t('请稍候'))
    const sites=available.flatMap(({provider,destination},i)=>get<HTMLInputElement>('[data-site="'+i+'"]').checked?[{provider,destination}]:[])
    const receipt=await action('local_instruction_profile',{op:'save',assistant_id,expectedVersion:version,
      operationId:crypto.randomUUID(),documents:read(),sites})
    if(receipt.version!==version+1)throw Error(t('保存回执不匹配，请重新核对'))
    dialog(title,`<p>${t(sites.length?'已保存，后续任务会使用所选说明。':'已保存在本机，尚未选择站点。')}</p>
      <div class="wrap">${btn('chatWith','开始对话',assistant_id,'primary')}${btn('instructionProfile','继续编辑',assistant_id)}</div>`)
  })
  const root=document.querySelector<HTMLElement>('#profileEditor')!
  const get=<T extends HTMLElement>(selector:string)=>root.querySelector<T>(selector)!
  const main=get<HTMLTextAreaElement>('#agentsBody'),enabled=get<HTMLInputElement>('#agentsEnabled')
  const skills=get<HTMLElement>('#profileSkills'),status=get<HTMLElement>('#notesStatus')
  let busy=false
  const read=():Documents=>({schema:'relay-instructions/1',agents:{enabled:enabled.checked,text:main.value},skills:
    [...skills.querySelectorAll('section')].map(row=>({enabled:row.querySelector('input')!.checked,text:row.querySelector('textarea')!.value}))})
  const add=(value:Item,id:string,open=false)=>{
    const row=document.createElement('section')
    row.className='entry'
    row.innerHTML=localize(`<div class="row"><label><input type="checkbox" ${checked(value.enabled)}>
      <span data-user-content>${e(id)}</span></label><button type="button">移除</button></div>
      <details ${open?'open':''}><summary>查看或编辑 SKILL.md</summary>
      <textarea aria-label="SKILL.md" rows="8" maxlength="32768"></textarea></details>`)
    row.querySelector('textarea')!.value=value.text
    row.querySelector('button')!.onclick=()=>row.remove()
    skills.append(row)
  }
  const show=({documents,ids}:Pick<Profile,'documents'|'ids'>)=>{
    main.value=documents.agents.text
    enabled.checked=documents.agents.enabled
    skills.replaceChildren()
    documents.skills.forEach((item,i)=>add(item,ids[i]))
  }
  show(result)
  main.oninput=()=>{enabled.checked=!!main.value.trim()}
  get('#notesAdd').onclick=()=>add({enabled:true,text:'---\nname: my-skill\ndescription: '+t('何时使用此技能')+'\n---\n\n'},t('新技能'),true)
  const picker=get<HTMLInputElement>('#notesFiles')
  get('#notesImport').onclick=()=>picker.click()
  async function process(run:()=>Promise<void>){
    if(busy)return
    busy=true
    status.textContent=''
    try{await run()}catch(error){status.textContent=t(String(error))}
    finally{busy=false}
  }
  picker.onchange=()=>void process(async()=>{
    const files=Array.from(picker.files??[])
    picker.value=''
    if(!files.length)return
    if(files.length>33||files.some(file=>file.size>(/\.json$/i.test(file.name)?262144:32768)))throw Error(t('文件过多或过大'))
    const before=read(),change=structuredClone(before)
    let json:unknown,hasAgents=false
    for(const file of files){
      let text=''
      try{text=new TextDecoder('utf-8',{fatal:true}).decode(await file.arrayBuffer())}
      catch{throw Error(t('请使用 UTF-8 编码的 Markdown 文件'))}
      if(files.length===1&&/\.json$/i.test(file.name)){
        try{json=JSON.parse(text)}catch{throw Error(t('请使用工作台导出的 JSON 迁移包'))}
      }
      else if(/^AGENTS\.md$/i.test(file.name)&&!hasAgents){change.agents={text,enabled:true};hasAgents=true}
      else if(/\.md$/i.test(file.name)&&!/^AGENTS\.md$/i.test(file.name))change.skills.push({enabled:true,text})
      else throw Error(t('请选择一个迁移包或一组 Markdown 文件'))
    }
    const next=await preview(json===undefined?change:json)
    if(!root.isConnected||JSON.stringify(read())!==JSON.stringify(before))throw Error(t('内容已更改，请重新导入'))
    show(next)
    status.textContent=t('已导入到编辑器，保存后生效。')
  })
  get('#notesExport').onclick=()=>void process(async()=>{
    const selected=exportSelection(read())
    if(!selected.agents.enabled&&!selected.skills.length)throw Error(t('请勾选要导出的内容'))
    const data=await preview(selected)
    if(root.isConnected)download('relay-instructions.json',data.documents)
  })
}
