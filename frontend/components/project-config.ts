import {action,isRecord,type Data} from './protocol.js'
import {btn,e,pairs,pre} from './view.js'
import {values} from './actions.js'

type Submit=(fields:Record<string,string>)=>Promise<void>|void
type Dialog=(title:string,html:string,button?:string,submit?:Submit)=>void
type Context={
 assistant_id:string,version:number,dialog:Dialog,refresh:()=>void,cliFields:string,
 cliValues:(fields:Record<string,string>)=>Data,changes:(data:Data)=>string,conflicts:(data:Data)=>string
}
const pattern=/^[A-Za-z0-9_-]{1,64}$/
const valid=(v:unknown):v is number=>Number.isSafeInteger(v)&&Number(v)>=0
const asJSON=(v:unknown)=>JSON.stringify(v,null,2)
const hint='项目编号只能包含 1 至 64 个英文字母、数字、短横线或下划线'
const summary=(v:Data)=>pairs([['新任务模型',v.model??'跟随渠道'],['推理档位',v.model_reasoning_effort??'跟随渠道']])

export async function readProject(assistant_id:string,version:number,project_id:string){
 if(!pattern.test(project_id))throw Error(hint)
 const r=await action('local_config',{assistant_id,op:'get',project_id})
 if(r.assistant_id!==assistant_id||r.version!==version||r.project_id!==project_id||
    !valid(r.project_version)||!isRecord(r.runtime)||!isRecord(r.project_values))
   throw Error('项目或助手配置已变化，请刷新后重新核对')
 return {runtime:r.runtime,values:r.project_values,revision:r.project_version}
}

export async function projectDialog(ctx:Context,selected=''){
 const {assistant_id,version,dialog,refresh,cliFields,cliValues,changes,conflicts}=ctx
 const invoke=(op:string,v:Data={})=>action('local_config',{assistant_id,op,...v})
 const listing=await invoke('projects')
 if(listing.assistant_id!==assistant_id||listing.version!==version||!Array.isArray(listing.projects))
   throw Error('助手配置已变化，请先刷新')
 const entries=listing.projects.filter(isRecord)
 const legacy=isRecord(listing.legacy_values)?listing.legacy_values:undefined
 const title=(name:string)=>name+' · '+(assistant_id==='default'?'默认助手':assistant_id)
 const open=async(project_id:string)=>{
  const {runtime,values:saved,revision}=await readProject(assistant_id,version,project_id)
  const history=revision?await invoke('history',{project_id}):undefined
  if(history&&(history.assistant_id!==assistant_id||history.project_id!==project_id||
     !Array.isArray(history.history)||history.history[0]?.version!==revision))throw Error('项目历史已变化，请重新读取')
  const rows=history&&Array.isArray(history.history)?history.history.filter(isRecord):[]
  const subject=project_id+' · 项目版本 '+revision
  const submit=async(v:Record<string,string>)=>{
   const restore=v.restore?Number(v.restore):undefined
   const edits=values(v.json)
   Object.assign(edits,cliValues(v))
   if(v.model.trim())edits.model=v.model.trim()
   if(v.effort)edits.model_reasoning_effort=v.effort
   const unset=v.unset.split(/[,，\s]+/).filter(Boolean)
   const changed=Object.keys(edits).length||unset.length||v.legacy==='yes'
   if(restore!==undefined&&changed)throw Error('回滚时请清空其他修改')
   if(!changed&&restore===undefined)throw Error('请先填写调整项或选择回滚版本')
   const edit=restore!==undefined?{project_version:restore}:{values:{...(v.legacy==='yes'?legacy:{}),...edits},unset}
   const fields={layer:'project',project_id,...edit}
   const r=await invoke('preview',fields)
   if(r.assistant_id!==assistant_id||r.version!==version||r.project_id!==project_id||
      r.project_version!==revision||!isRecord(r.runtime))throw Error('项目或助手版本已变化，请重新打开核对')
   const op=restore===undefined?'set':'rollback',operationId=crypto.randomUUID()
   dialog(title('核对项目配置'),'<p>'+e(subject)+(op==='rollback'?' · 恢复到版本 '+restore:'')+'</p>'+
     '<h3>项目层调整</h3>'+changes({changes:r.layer_changes})+'<h3>合并后的新任务</h3>'+
     summary(r.runtime)+changes(r)+conflicts(r)+
     '<p>只影响这个助手在该项目中的新任务。原任务继续使用原配置。</p>','保存项目版本',async()=>{
      const result=await invoke(op,{...fields,operationId,expectedVersion:version,expectedProjectVersion:revision})
      if(result.assistant_id!==assistant_id||result.version!==version||result.project_id!==project_id||
         result.project_version!==revision+1||!isRecord(result.runtime))throw Error('项目保存回执不一致，请刷新核对')
      refresh()
      dialog(title('已保存项目配置'),'<p>'+e(project_id)+' · 项目版本 '+(revision+1)+'</p>'+summary(result.runtime))
     })
  }
  dialog(title(subject),summary(runtime)+'<details><summary>当前项目层 · '+Object.keys(saved).length+' 项</summary>'+pre(asJSON(saved))+'</details>'+
   '<div class="grid"><label>模型<input name="model" maxlength="96" placeholder="留空保持原值"></label>'+
   '<label>推理档位<select name="effort"><option value="">保持原值</option>'+
   ['none','minimal','low','medium','high','xhigh','max','ultra','persistent'].map(k=>'<option>'+k+'</option>').join('')+'</select></label></div>'+
   '<details><summary>Codex CLI 专属配置</summary><div class="grid">'+cliFields+'</div></details>'+
   '<details><summary>其他字段与继承</summary><label>追加配置 · JSON 对象<textarea class="code" name="json" rows="4" maxlength="60000">{}</textarea></label>'+
   '<label>恢复继承的字段，以逗号分隔<input name="unset"></label></details>'+
   (legacy?'<details><summary>未绑定项目的旧配置 · 已停用</summary>'+pre(asJSON(legacy))+
    '<label class="ack"><input type="checkbox" name="legacy" value="yes">将旧配置加入这个项目，新填字段优先</label></details>':'')+
   (revision?'<details><summary>项目历史与回滚</summary><label>单独恢复一个版本<select name="restore"><option value="">不回滚</option>'+
    rows.filter(v=>valid(v.version)&&v.version<revision).map(v=>'<option value="'+v.version+'">版本 '+v.version+' · '+
     e(new Date(Number(v.at)).toLocaleString('zh-CN'))+'</option>').join('')+
    '<option value="0">清空这一层，恢复继承</option></select></label></details>':'')+
   '<p>在本机设置之后、助手独立设置之前合并。项目编号不会授予目录访问权。</p>','预览项目差异',submit)
 }
 if(selected)return open(selected)
 dialog(title('项目配置'),'<p>选择一个项目，或输入新编号。仅对这位助手生效。</p>'+
  '<label>本地项目编号<input required maxlength="64" name="project_id" autocomplete="off" placeholder="例如 example"></label>'+
  (legacy?'<p class="alert">未绑定项目的旧配置已停用。选定项目后可以预览并重新保存。</p>':'')+
  entries.map(row=>'<div class="row entry"><span>'+e(row.project_id)+' · 版本 '+e(row.project_version)+' · '+e(row.fields)+
   ' 项</span>'+btn('projectConfig','查看与调整',String(row.project_id))+'</div>').join(''),'读取项目配置',v=>open(v.project_id.trim()))
}
