import {z} from 'zod';
import {access} from './task.js';
import type {Job} from '../task-policy.js';

const permissions=['list_files','read_file','write_file','run'] as const;
export const boxNames=[...permissions,'edit_file','apply_patch','view_image'] as const;
export type BoxName=typeof boxNames[number];
export const toolNames=[...permissions,'web_search'] as const;
export type ToolName=typeof toolNames[number];
export const isBox=(name:unknown):name is BoxName=>boxNames.some(n=>n===name);
export const selection=z.strictObject({
 list_files:z.boolean(),read_file:z.boolean(),write_file:z.boolean(),
 run:z.enum(['off','confirm','allow']),web_search:z.boolean()
});
export type Selection=z.infer<typeof selection>;
export type LiveTools={
 version:number,choice:Selection,available:Selection,declared:BoxName[],ready:boolean,
 installed:boolean,structured:boolean,connected:boolean,nativeExec?:boolean,dynamicSteps?:boolean,cancellable?:string[],
 agents?:{depth:number,max_depth:number}
};
export const none=():Selection=>({list_files:false,read_file:false,write_file:false,run:'off',web_search:false});
export function initialTools(j:Job):Selection{
 const mode=access(j);
 return {list_files:!!mode,read_file:!!mode,write_file:mode==='write'||mode==='exec',
  run:mode==='exec'?j.command_review?'confirm':'allow':'off',
  web_search:j.network==='public-search'&&j.tools.includes('research')};
}
// An edit compares existing text and writes a replacement. It requires
// both grants even if an older client keeps advertising the method.
export function activeNames(s:Selection,declared:readonly BoxName[]=boxNames){
 const enabled:(ToolName|BoxName)[]=toolNames.filter(k=>k==='run'?s.run!=='off':s[k]);
 if(s.read_file&&s.write_file&&declared.includes('edit_file'))enabled.push('edit_file');
 if(s.read_file&&s.write_file&&declared.includes('apply_patch'))enabled.push('apply_patch');
 if(s.read_file&&declared.includes('view_image'))enabled.push('view_image');
 return enabled;
}
export function level(s:Selection){
 return s.run!=='off'?'exec':s.write_file?'write':s.read_file||s.list_files?'read':'';
}
export function boxDefinitions(s:Selection,declared:readonly BoxName[]=boxNames){
 return activeNames(s,declared).filter(isBox).filter(name=>declared.includes(name)).map(name=>{
  const fields:Record<string,string>=name==='list_files'||name==='view_image'?{path:'string'}:
   name==='read_file'?{path:'string',start_line:'integer',end_line:'integer',start_column:'integer',page_version:'string'}:
   name==='write_file'?{path:'string',text:'string'}:
   name==='apply_patch'?{patch:'string'}:
   name==='edit_file'?{path:'string',old_text:'string',new_text:'string'}:
   {[s.run==='confirm'?'argv':'command']:s.run==='confirm'?'array':'string',seconds:'integer',timeout:'integer',cwd:'string'};
  const required=name==='list_files'?[]:name==='read_file'?['path']:name==='run'?[s.run==='confirm'?'argv':'command']:Object.keys(fields);
  const parameters={type:'object',additionalProperties:false,required,
   properties:Object.fromEntries(Object.entries(fields).map(([k,type])=>[k,k==='page_version'?{type,pattern:'^[a-f0-9]{64}$'}:type==='array'?{type,items:{type:'string'},minItems:1,maxItems:256}:
    type==='integer'?name==='run'?{type,minimum:0,maximum:604800}:{type,minimum:1,maximum:33554433}:{type}]))};
  return {name,parameters,scope:name==='run'?'exec':['write_file','edit_file','apply_patch'].includes(name)?'write':'read',location:'isolated-copy' as const};
 });
}
export function codeToolNames(live:LiveTools,webDeclared:boolean){
 if(!live.connected)return [];
 const {choice,available,declared}=live;
 const allowed=activeNames(choice,declared);
 const local=live.installed&&live.ready?activeNames(available,declared).filter(isBox)
  .filter(n=>declared.includes(n)&&allowed.includes(n)&&
   (n!=='run'||choice.run===available.run&&live.structured===(choice.run==='confirm'))):[];
 const names=local.map(name=>'mcp__box__'+name);
 if(live.nativeExec&&local.includes('run')&&available.run==='allow')names.push('exec_command','write_stdin');
 for(const name of ['apply_patch','view_image'] as const)if(local.includes(name))names.push(name);
 if(available.web_search&&choice.web_search&&webDeclared)names.push('web__run');
 return names;
}
export function describeTools(s:Selection,declared:readonly BoxName[]=boxNames,nativeExec=false,dynamic=false){
 const local=boxDefinitions(s,declared).map(({name,parameters})=>'tools.mcp__box__'+name+'({'+
   Object.entries(parameters.properties).map(([key,t])=>key+(parameters.required.includes(key)?'':'?')+': '+(t.type==='array'?'string[]':t.type)).join(', ')+'})');
 return ['当前工具范围以这份清单为准，不得调用宿主命令。',local.length?
  (nativeExec&&s.run==='allow'&&declared.includes('run')?'优先使用 Codex 原生 tools.exec_command({cmd, workdir?, tty?, yield_time_ms?}) 与 tools.write_stdin({session_id, chars})。仅在 /work 内执行，不要提权。':'')+
  (declared.includes('apply_patch')&&s.read_file&&s.write_file?'可直接使用 tools.apply_patch(补丁字符串)，文件路径相对 /work。':'')+
  (declared.includes('view_image')&&s.read_file?'用 image(await tools.view_image({path})) 查看副本内图片，预览会发给所选模型。':'')+
  '在 functions.exec 中用 text(ALL_TOOLS) 查看本次工具，或用 text(await tools.mcp__box__方法名({...}))。'+
  (dynamic?'隔离副本可在同一次调用里用上一步结果作为下一步工具参数，支持变量、条件、循环、数组和字符串处理。例：const r=await tools.exec_command({cmd:"ls"});text(r.output.trim())。独立命令和只读工具可用 Promise.all 并行调用。修改同一文件、依赖前一步结果或操作同一个终端时请依次 await。已授权的搜索使用公开关键词。失败前的步骤可能已完成，请勿重放。':
   '参数用静态对象，可用 const、字符串拼接和 for…of 遍历固定数组。工具结果不能直接作参数。')+'可用的副本工具有 '+
  local.join('、')+'。路径相对 /work，行列从 1 起，end_line 含末行。'+
  (s.read_file&&declared.includes('read_file')?'read_file 分页优先按返回的 resume 全部参数续读。收到 page_changed 时丢弃旧页，从原范围重读。旧版仅返回 next 坐标，不要添加 page_version。':'')+
  (activeNames(s,declared).includes('edit_file')?'edit_file 只替换唯一匹配。':'')+
  (s.run!=='off'?'seconds 与 timeout 二选一。':''):
  '当前没有副本工具。',s.web_search?'允许公开网页检索，不传私有内容。':'不使用联网检索。'].join('');
}
export function scopedJob(j:Job,s:Selection):Job{
 const mode=level(s);
 return {...j,tools:[...(mode?['filesystem' as const]:[]),...(mode==='exec'?['shell' as const]:[]),
  ...(s.web_search?['research' as const]:[])],file_access:mode==='write'||mode==='read'?mode:undefined,
  command_review:s.run==='confirm'||undefined,network:s.web_search?'public-search':'disabled'};
}
