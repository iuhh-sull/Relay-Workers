import {z} from 'zod';
import {current,records} from '../config/records.js';
import type {Job} from '../task-policy.js';
import {fail} from '../core/errors.js';
import {access} from './task.js';

const modes=['text','read','write','exec'] as const;
export const policy=z.strictObject({
 max_access:z.enum(modes),public_search:z.boolean(),allow_whole_bundle:z.boolean(),
 default_fallback:z.boolean().optional(),
 auto_start_bundles:z.array(z.string().regex(/^[A-Za-z0-9_-]{1,64}$/)).max(100).optional(),
 providers:z.array(z.string().regex(/^[a-z][a-z0-9_-]{1,30}$/)).min(1).nullable()
});
export type Ceiling=z.infer<typeof policy>;
// This is a ceiling, separate from approval of any one task. It cannot
// grant a file, enable a tool, select a provider, or authorize a transfer.
export function assistantCeiling(assistant_id='default'){
 const {version,data}=current<Ceiling|null>('task_limits',assistant_id,null);
 return {version,policy:data};
}
export function ceilings(){
 return new Map(records<Ceiling|null>('task_limits').map(r=>[r.assistant_id,{version:r.version,policy:r.data}]));
}
export function scopeConflict(j:Job,provider:string,rule=assistantCeiling(j.assistant_id)){
 const p=rule.policy;
 if(!p)return;
 if(p.providers&&(!p.providers.includes(provider)||j.approved_providers.some(id=>!p.providers!.includes(id))))
  return '所选站点或接力候选超出助手上限，请核对站点';
 const level=access(j)||'text';
 if(modes.indexOf(level)>modes.indexOf(p.max_access)||p.max_access==='text'&&j.bundle)
  return '本地文件或命令权限超出助手上限，请缩小本次范围';
 if(!p.public_search&&j.network==='public-search')return '该助手未开放公开搜索，请关闭本次搜索';
 if(j.bundle&&!j.selected_files&&!p.allow_whole_bundle)
  return '该助手仅接收逐项选择的副本，请使用 selected_files 列明文件';
}
export function enforceCeiling(j:Job,provider:string){
 const rule=assistantCeiling(j.assistant_id);
 const conflict=scopeConflict(j,provider,rule);
 if(conflict)fail(conflict);
 return rule;
}
