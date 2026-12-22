import {createHash} from 'node:crypto';
import type {Job} from '../task-policy.js';

// This decision is shared by both runtime adapters and the protocol validator.
// A role can remove a capability. It can never restore a denied one.
export function access(j:Job):''|'read'|'write'|'exec'{
 const local=j.tools.filter(t=>t!=='research');
 if(j.workspace!=='isolated-copy'||!local.length)return '';
 if(j.role==='reviewer'||j.file_access==='read')return 'read';
 if(j.file_access==='write'||local.every(t=>t==='filesystem'))return 'write';
 return 'exec';
}
// A restricted entry can check the approved file set without returning
// names, project paths or file contents in the task status.
export function copyBinding(bundle:string,files:NonNullable<Job['selected_files']>){
 const entries=files.map(x=>[x.file,x.sha256] as const).sort(([a],[b])=>a<b?-1:a>b?1:0);
 return createHash('sha256').update(JSON.stringify([bundle,entries])).digest('hex');
}
export function taskScope(j:Job){
 const selected=j.selected_files;
 const copy_binding=j.bundle&&selected?.length&&selected.every(f=>f.sha256)?copyBinding(j.bundle,selected):undefined;
 return {version:1,...(copy_binding?{copy_binding}:{}),classification:j.classification,workspace:j.workspace,
  tools:j.tools,network:j.network,fallback:j.fallback,approved_providers:j.approved_providers,
  ...(j.command_review?{command_review:true}:{}),access:access(j)||'text',file_access:j.file_access,timeout:j.timeout,max_turns:j.max_turns,token_budget:j.token_budget,...(j.token_reservation!==undefined?{token_reservation:j.token_reservation}:{})};
}
