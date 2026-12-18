import {createHash} from 'node:crypto';
import {activeNames,boxNames,initialTools,toolNames,describeTools,type BoxName,type Selection} from './toolset.js';
import type {Job} from '../task-policy.js';

export const reasons={
 expression:'此表达式暂不支持，请使用具名本地工具，或在副本内用 Python 或 Bash 处理数据',
 undeclared:'当前客户端未声明该工具',identity:'工具名称或命名空间不匹配',format:'参数与当前工具格式不兼容',
 not_installed:'隔离区缺少工具或依赖',disabled:'本次授权已关闭',mode:'当前模式不支持该工具',
 offline:'执行器未连接',path:'路径超出本次副本范围',private_search:'只允许公开检索',
 changed:'工具授权已经变化，旧调用未执行',uncertain:'操作可能已经执行，请先核对回执'
} as const;
export type Reason=keyof typeof reasons;
type Missing=typeof toolNames[number]|BoxName|'unavailable'|'format'|'path'|'private_search';
type Stage='declaration'|'mapping'|'arguments'|'policy'|'executor';
export function safeToolName(value:unknown){
 if(typeof value!=='string')return 'unknown';
 if(value==='edit_file'||toolNames.some(t=>t===value)||['exec','wait','functions.exec','functions.wait','web__run','exec_command','write_stdin','apply_patch','view_image','update_plan'].includes(value))return value;
 return 'tool-'+createHash('sha256').update(value).digest('hex').slice(0,10);
}
export class CapabilityDenied extends Error{
 tool:string;
 call_type='unknown';
 stage:Stage;
 reason:Reason;
 constructor(readonly missing:Missing,reason?:Reason,stage?:Stage,name?:unknown,kind?:unknown){
  const why=reason??(missing==='format'||missing==='path'||missing==='private_search'?missing:
   missing==='unavailable'?'undeclared':'disabled');
  super('未授权或无法调用 · '+reasons[why]);
  this.reason=why;
  this.stage=stage??(why==='format'||why==='path'?'arguments':why==='undeclared'?'declaration':'policy');
  this.tool=safeToolName(name??missing);
  this.kind(kind);
 }
 kind(kind:unknown){
  if(typeof kind==='string'&&['function_call','custom_tool_call','mcp_call','web_search_call','tools/call'].includes(kind))
   this.call_type=kind;
  return this;
 }
}
export type ToolDenial=ReturnType<typeof deniedOperation>;
export function deniedOperation(job:Job,denial:CapabilityDenied,choice:Selection=initialTools(job),version=0,
 declared:readonly BoxName[]=boxNames,nativeExec=false,code=true,dynamic=false){
 const allowed=['text',...activeNames(choice,declared)];
 const alternative=['exec_command','write_stdin'].includes(denial.tool)&&choice.run==='confirm'?
  '本单设为逐条确认。请用 tools.mcp__box__run({argv:[程序名, ...参数]})，或在本次工具中允许命令并重载。':
  ['exec_command','write_stdin'].includes(denial.tool)&&choice.run==='off'?'本任务未开放执行命令。请在副本内执行模式下使用。':
  denial.reason==='uncertain'?'先核对工具回执和已保存的副本，禁止重复执行。':
  denial.reason==='private_search'?'请单独使用公开关键词或无需登录的公网链接，不要将本地工具结果拼入检索词。':
  denial.reason==='path'?'请使用工作副本中的相对路径，或直接返回文字建议。':
  denial.reason==='offline'||denial.reason==='not_installed'?'请在工作台刷新工具检查，或先给出文字说明。':
  denial.reason==='disabled'||denial.reason==='changed'?'继续处理已授权部分，需要更多权限时请本人在工具面板中调整。':
  '请按当前声明调用工具，无法使用时直接用文字回答。';
 return {code:'operation_denied',executed:denial.reason==='uncertain'?null:false,missing:denial.missing,
  tool:denial.tool,call_type:denial.call_type,stage:denial.stage,reason:denial.reason,policy_version:version,
  message:reasons[denial.reason],allowed,alternative,
  guidance:(code?describeTools(choice,declared,nativeExec,dynamic):'按本轮工具声明继续，缺少工具时直接用文字回答。')+
   ' 不要重放已执行的操作，不能自行扩大权限。'};
}
