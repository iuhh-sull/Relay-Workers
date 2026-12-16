import {action,validId,type Detail,type Provider} from './protocol.js'
import {e,label,pairs,pre} from './view.js'

type Dialog=(title:string,html:string,button?:string,submit?:(v:Record<string,string>)=>Promise<void>)=>void

// The request contains selectors and hashes. Only the service opens files,
// and only from the sealed results for the displayed answer.
export async function peerReviewDialog(d:Detail,providers:Provider[],valid:()=>boolean,dialog:Dialog,open:(id:string)=>void,next=false) {
  const {assistants}=await action('assistant_list')
  if(!valid()||!Array.isArray(assistants)||!providers.length)throw Error('请重新核对本轮答复、站点和助手')
  const files=d.artifacts_enabled?d.files?.filter(f=>f.status!=='deleted'&&f.sha256)??[]:[]
  const source=d.assistant_id??'default'
  const stamp={job_id:d.job_id,reply:d.reply,expected_version:d.event}
  const api=next?'local_next_stage':'local_peer_review'
  const actionLabel=next?'接手助手':'审查助手'
  const levels:Record<string,string>={text:'仅文字',read:'只读副本',write:'读写副本，不执行',exec:'副本内执行'}
  const roles=['developer','tester','analyst','creator','general']
  const options=(ids:string[],format:(id:string)=>string)=>ids.map(id=>`<option value="${e(id)}">${e(format(id))}</option>`).join('')
  dialog(next?'交给下一位':'发起独立审查',`<p>${next?'为下一步创建独立会话。只交付你选择的材料。重新指定工作范围，关闭联网搜索。':'创建单独的只读会话。审查者只能看到你选中的材料和本次要求，不能执行命令或联网搜索。'}</p>
    <div class="grid">
      <label>${actionLabel}<select name="reviewer" required>${assistants.map(a=>
        `<option value="${e(a.assistant_id)}">${e(a.assistant_id==='default'?'默认助手':a.assistant_id)}${source===a.assistant_id?' · 新会话':''}</option>`).join('')}</select></label>
      <label>目标站点<select name="target" required>${providers.some(p=>p.id===d.provider)?'':'<option value="">请选择</option>'}${providers.map(p=>
        `<option value="${e(p.id)}" ${p.id===d.provider?'selected':''}>${e(label(p.id))}</option>`).join('')}</select></label>
    </div>
    ${next?`<div class="grid"><label>本次角色<select name="stageRole" required>${options(roles,label)}</select></label>
      <label>本次范围<select name="stageAccess" required><option value="auto">有文件时只读，否则仅文字</option>
      ${options(Object.keys(levels),id=>levels[id])}</select></label></div>`:''}
    <label>${next?'下一步要求':'本次审查要求'}<textarea rows="3" required name="note" maxlength="4000" placeholder="说明目标、允许的改动与验收办法">${next?'':'请独立检查所选材料，列出具体问题和依据，说明哪些结论仍需验证。'}</textarea></label>
    <div class="scopeBox"><strong>第 ${e(d.reply||1)} 次答复 · 选择材料</strong>
      <label class="ack"><input type="checkbox" name="include">附上本轮答复正文</label>
      ${files.map((f,i)=>`<label class="ack"><input type="checkbox" name="review${i}"><span>${e(f.file)} · ${e(f.bytes)} 字节</span></label>`).join('')}
      <small>可以只选答复或变更后的文本文件。原输入、聊天、待发消息和日志不会自动附带。</small></div>
    <label class="ack"><input type="checkbox" name="queue">先排队，资源可用时再由我确认</label>`,
    next?'预览交付材料':'预览审查材料',async fields=>{
      const assistant=assistants.find(a=>a.assistant_id===fields.reviewer)
      const provider=providers.find(p=>p.id===fields.target)
      if(!valid()||!provider||!assistant)throw Error('答复或目标已更新，请重新选择')
      const selected=files.filter((_,i)=>fields['review'+i]).map(({file,sha256})=>({file,sha256}))
      if(!fields.include&&!selected.length)throw Error('请勾选答复或至少一个文件')
      const access=next&&fields.stageAccess!=='auto'?fields.stageAccess:selected.length?'read':'text'
      const role=next?fields.stageRole:'reviewer'
      if(!Object.hasOwn(levels,access)||next&&!roles.includes(role))throw Error('请重新选择角色和权限')
      if(access==='text'&&selected.length)throw Error('仅文字时请取消所有文件')
      if(access==='read'&&!selected.length)throw Error('只读任务至少需要一份文件')
      const selection={...stamp,...(next?{role,access}:{}),assistant_id:fields.reviewer,config_version:assistant.version,provider:provider.id,
        note:fields.note,include_answer:!!fields.include,files:selected,queue:!!fields.queue}
      const p=await action(api,{op:'preview',...selection})
      if(!valid()||p.version!==d.event||p.job_id!==d.job_id||p.reply!==d.reply||p.provider!==provider.id||
          p.role!==role||p.access!==access||p.assistant_id!==fields.reviewer||p.queue!==selection.queue||p.include_answer!==selection.include_answer||
          typeof p.prompt!=='string'||!Array.isArray(p.files)||p.files.length!==selected.length||
          p.files.some((f,i)=>f.file!==selected[i].file||f.sha256!==selected[i].sha256||typeof f.text!=='string')||
          typeof p.proof!=='string'||!/^[a-f0-9]{64}$/.test(p.proof)||!Number.isSafeInteger(p.expires_at)||
          !d.demo&&provider.host&&provider.host!==p.host)
        throw Error('预览与所选内容不一致，请刷新')
      const operation_id=crypto.randomUUID()
      const execution=next&&access==='exec'
      dialog(next?'核对下一步':'核对独立审查',pairs([[actionLabel,p.assistant_id],['角色',label(role)],['目标站点',d.demo?'仅本机演练':label(provider.id)+' · '+p.host],
        ['模型与档位',p.model+' · '+p.effort],['工作区',levels[access]],['变更文件',selected.length]])+
        (d.demo?'<p>本机演练只统计文字和数字，不会执行命令或调用模型。</p>':provider.id!==d.provider?
          '<p class="alert">目标站点与原站不同。启动后，该站点可以读取下列内容。</p>':'')+
        '<h3>本次要求与所选答复</h3>'+pre(p.prompt)+
        p.files.map(f=>`<details><summary>${e(f.file)} · ${e(f.bytes)} 字节</summary><small>SHA-256　${e(f.sha256)}</small>${pre(f.text)}</details>`).join('')+
        (execution?'<label class="ack alert"><input type="checkbox" required name="execute"><span>我已检查所选材料，允许助手在隔离副本内执行命令。命令可以修改全部所选副本。</span></label>':'')+
        '<p>只创建本机任务。启动时需再次确认。不会自动合并或替你验收。</p>',
        next?selection.queue?'加入后续队列':'创建待确认任务':selection.queue?'加入审查队列':'创建待确认审查',async confirmation=>{
          if(!valid()||Number(p.expires_at)<=Date.now())throw Error('预览已失效，请重新核对')
          if(execution&&!confirmation.execute)throw Error('请核对本次执行权限')
          const request={...selection,...(next?{allow_execution:execution}:{}),proof:p.proof,expires_at:p.expires_at,operation_id}
          const result=await action(api,{op:'create',...request}).catch(async err=>{
            const receipt=await action(api,{op:'receipt',job_id:d.job_id,operation_id})
            if(receipt.state==='unknown')throw err
            return receipt
          })
          if(result.job_id!==d.job_id||result.operation_id!==operation_id||result.proof!==p.proof||result.delivered!==false||
              result.reply!==d.reply||result.version!==d.event+1||typeof result.id!=='string'||!validId(result.id)||result.id===d.job_id)
            throw Error('任务回执不匹配，请回到原任务核对')
          open(result.id)
        })
    })
}
