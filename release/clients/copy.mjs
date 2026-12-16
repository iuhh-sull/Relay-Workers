// The owner chooses a staged inbox ID, never a host path. This module runs
// locally at prepare time. A caller cannot supply its own file list or level.
import {createHash} from 'node:crypto';
import {z} from 'zod';
import {projectId} from '../../src/config/fields.ts';
import {dataRoot,refreshLocation} from '../../src/config/paths.ts';
import {readBundle} from '../../src/permissions/bundle.ts';
import {copyBinding} from '../../src/permissions/task.ts';
import {blockedCopyPath} from '../../shared/copy-path.ts';

const sha=z.string().regex(/^[0-9a-f]{64}$/);
export const copySchema=z.strictObject({
  bundle:projectId,level:z.enum(['read','write','exec']),command_review:z.boolean(),
  files:z.array(z.strictObject({file:z.string().refine(name=>!blockedCopyPath(name)),sha256:sha})).min(1).max(500),
  binding:sha
}).refine(c=>(!c.command_review||c.level==='exec')&&c.binding===copyBinding(c.bundle,c.files));

export function snapshotBundle(bundle,level,review){
  refreshLocation();
  const source=readBundle(dataRoot,{bundle:projectId.parse(bundle),network:'disabled'});
  const files=Array.from(source,([file,bytes])=>({file,sha256:createHash('sha256').update(bytes).digest('hex')}));
  const copy=copySchema.parse({bundle,level,command_review:review,files,binding:copyBinding(bundle,files)});
  const bytes=[...source.values()].reduce((n,b)=>n+b.length,0);
  return {copy,bytes};
}

export function copyFields(copy){
  return {classification:'approved-copy',workspace:'isolated-copy',bundle:copy.bundle,selected_files:copy.files,
    ...(copy.level==='exec'?{tools:['filesystem','shell'],command_review:copy.command_review}:
      {tools:['filesystem'],file_access:copy.level})};
}

export function sameCopyScope(copy,s,tools){
  const original=copyFields(copy);
  if(s.workspace!==original.workspace||s.classification!==original.classification||
      s.copy_binding!==copy.binding||s.access!==copy.level||s.file_access!==original.file_access||
      !!s.command_review!==copy.command_review||JSON.stringify(s.tools)!==JSON.stringify(original.tools))return false;
  // Live tools may be more restrictive than the initial grant. If the owner
  // widens it in the workbench, the original client must stop receiving data.
  const choice=tools?.requested;
  if(!choice||choice.web_search!==false||!['off','confirm','allow'].includes(choice.run))return false;
  if(copy.level==='read'&&choice.write_file)return false;
  if(copy.level!=='exec'&&choice.run!=='off')return false;
  return !copy.command_review||choice.run!=='allow';
}
