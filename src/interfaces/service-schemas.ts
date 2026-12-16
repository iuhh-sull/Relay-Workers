import {z} from 'zod';
import {configInput} from '../config/index.js';
import {scopeSchema} from '../permissions/index.js';
import {extensionInput} from '../extensions/index.js';
import {memoryInput} from '../memory/index.js';

export const write={operation_id:z.string().trim().min(1).max(128),expected_version:z.int().nonnegative()};
const operation=<T extends string,S extends z.ZodRawShape>(op:T,fields:S)=>z.strictObject({op:z.literal(op),...fields});
const config=configInput.shape;
const assistant={assistant_id:config.assistant_id};
const version={...assistant,version:config.version};
const changes={...assistant,layer:z.literal('assistant').optional(),values:config.values,unset:config.unset};
const hasChanges=(v:{values?:unknown,unset?:unknown})=>!!v.values||Array.isArray(v.unset)&&v.unset.length>0;

// Only public operations belong in MCP. Local approval, bulk cleanup, project
// mutation and extension activation remain exclusive to the owner's workbench.
export const assistantConfig=z.discriminatedUnion('op',[
 operation('get',{...version,project_id:config.project_id,project_version:config.project_version}),
 operation('history',assistant),operation('diff',{...version,fromVersion:config.fromVersion}),
 operation('export',version),operation('catalog',assistant),
 operation('preview',changes).refine(hasChanges,{path:['values']}),
 operation('set',{...changes,...write}).refine(hasChanges,{path:['values']}),
 operation('import',{...changes,...write,cliVersion:config.cliVersion}).refine(hasChanges,{path:['values']}),
 operation('copy',{...version,...write,from:config.assistant_id.unwrap()}),
 operation('rollback',{...version,...write,version:config.version.unwrap()})
]);
export const permissions=z.discriminatedUnion('op',[
 operation('list',assistant),operation('check',{...assistant,scope:scopeSchema}),
 operation('request',{...assistant,...write,scope:scopeSchema,expiresAt:z.int().positive()})
]);
const ext=extensionInput.shape;
const extension={...assistant,id:ext.id.unwrap()};
export const extensions=z.discriminatedUnion('op',[
 operation('list',assistant),operation('inspect',extension),operation('history',extension),
 operation('preview',{...assistant,id:ext.id,manifest:ext.manifest.unwrap()})
]);
const m=memoryInput.shape;
const scope={assistant_id:m.assistant_id,project_id:m.project_id,job_id:m.job_id,temporary:m.temporary};
const page={...scope,kind:m.kind,file:m.file,tags:m.tags,query:m.query,include_disabled:m.include_disabled,
 since:m.since,until:m.until,limit:m.limit,offset:m.offset};
const item={...scope,id:m.id.unwrap()};
const content={text:m.text,tags:m.tags,file:m.file,evidence:m.evidence,topic:m.topic,expires_at:m.expires_at,
 pinned:m.pinned,disabled:m.disabled};
export const memory=z.discriminatedUnion('op',[
 operation('list',page),operation('search',page),operation('export',page),
 operation('get',{...item,include_disabled:m.include_disabled}),
 operation('add',{...scope,...content,...write,kind:m.kind,source:m.source,text:m.text.unwrap(),expected_version:z.literal(0)}),
 operation('update',{...item,...content,...write}),operation('pin',{...item,...write,pinned:m.pinned}),
 operation('disable',{...item,...write,disabled:m.disabled}),operation('delete',{...item,...write})
]);
export const serviceDefaults=new Map([
 ['assistant_config','get'],['worker_permissions','list'],['worker_extensions','list'],['worker_memory','list']
]);

// Zod's union mismatch contains no enum values. Check the discriminator
// independently so the normal error formatter can suggest valid operations.
const serviceSchemas={assistant_config:assistantConfig,worker_permissions:permissions,worker_extensions:extensions,worker_memory:memory};
const opChecks=new Map(Object.entries(serviceSchemas).map(([name,input])=>[name,
 z.object({op:z.enum(input.options.map(s=>s.shape.op.value))})]));
export function checkDiscriminator(name:string,raw:unknown,wrapped=false){
 const check=opChecks.get(name);
 if(!check)return;
 if(wrapped)z.object({params:check}).parse(raw);
 else check.parse(raw);
}
