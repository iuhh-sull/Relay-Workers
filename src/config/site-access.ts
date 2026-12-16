import {createHash} from 'node:crypto';
import {fail} from '../core/errors.js';
import {state} from './paths.js';
import {readBudgetAt,type SitePolicy} from './budget.js';
import type {Provider} from '../task-policy.js';

export function siteFlags(p?:Pick<Provider,'endpoint_scope'|'auth_mode'|'upstream_gateway'|'strict_destination'>){
 return {endpoint_scope:p?.endpoint_scope??'public',auth_mode:p?.auth_mode??'vault',
  upstream_gateway:!!p?.upstream_gateway,strict_destination:!!p?.strict_destination};
}

// Only a fingerprint of the destination and credential slot goes in the
// task record. No URL or key material needs to travel in an assistant prompt.
export function destination(p:Provider){
 const f=siteFlags(p);
 // The old four-field encoding already denotes a public direct vault site.
 // Preserve that exact digest for existing tasks and restricted grants.
 const extension=f.endpoint_scope==='public'&&f.auth_mode==='vault'&&!f.upstream_gateway&&!f.strict_destination?[]:
  [f.endpoint_scope,f.auth_mode,f.upstream_gateway,f.strict_destination];
 return createHash('sha256').update(JSON.stringify([p.backend,p.baseURL,p.secret,!!p.manual_model,...extension])).digest('hex');
}
export function sitePolicy(provider:string){
 return readBudgetAt(state)?.sites?.[provider];
}
export function siteRestriction(policy:SitePolicy|undefined,model?:string){
 if(policy?.paused)return 'site_paused';
 if(model&&policy?.models&&!policy.models.includes(model))return 'site_model';
}
export const siteMessages={
 site_paused:'本站已暂停。可在工作台的站点与限额中恢复，已保存的成果仍可取回。',
 site_model:'指定模型不在本站允许列表内。请核对站点设置或另建任务，不会自动改用其他模型。',
 site_changed:'站点绑定已改变或不可用。请恢复原配置，或核对站点后另建任务。'
};
export function checkSite(provider:string,model?:string){
 const code=siteRestriction(sitePolicy(provider),model);
 if(code)fail(siteMessages[code]);
}
