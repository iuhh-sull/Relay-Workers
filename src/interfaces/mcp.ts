import {z} from 'zod';
import type {Tool} from '@modelcontextprotocol/sdk/types.js';
import {legacyWrites} from './legacy.js';
import {write,serviceDefaults,checkDiscriminator,memory} from './service-schemas.js';
import {componentArgs} from '../components.js';
import {fail} from '../core/errors.js';
import {retryFields} from '../config/runtime.js';

type Input=Record<string,any>;
export type Definition={schema:z.ZodType,description:string,run:(raw:Input,extra:any)=>Promise<any>};
type Route={target:string,schema:z.ZodType,unwrap?:(input:Input)=>Input};
type Intent={description:string,key?:string,initial?:string,routes:Map<string,Route>};
const asObject=(s:z.ZodType)=>s as z.ZodObject;
const selector=(values:string[])=>z.enum(values as [string,...string[]]);
const requireFields=(...required:string[])=>({required});
const when=(key:string,value:string,...fields:string[])=>({
 if:{required:[key],properties:{[key]:{const:value}}},then:requireFields(...fields)
});
const inspection=[when('op','record','operation_id','expected_version'),when('op','get','event')];
const projectSources=[requireFields('bundle'),requireFields('folder','provider')];
const enqueue=[
 {required:['job'],properties:{expected_version:{const:0}},not:{anyOf:[requireFields('job_id'),requireFields('message')]}},
 {required:['job_id','message'],propertyNames:{enum:['op','job_id','message','operation_id','expected_version']}}
];
const writePair={operation_id:['expected_version'],expected_version:['operation_id']};
// A number of MCP clients use properties.*.type without traversing anyOf.
// Publish a concrete type (or JSON Schema type list) as well as the exact
// branch validators. Only truly polymorphic fields retain a type list.
function typeHint(field:Input):string|string[]|undefined{
 if(field.type)return field.type;
 if(field.const!==undefined)return typeof field.const;
 const types=[...new Set<string>((field.oneOf??field.anyOf??[]).flatMap((v:Input)=>typeHint(v)??[]))];
 return types.length===1?types[0]:types.length?types:undefined;
}
function annotate(input:Input){
 if(input.properties)for(const field of Object.values<Input>(input.properties))annotate(field);
 if(input.items)annotate(input.items);
 if(!input.type&&(input.anyOf||input.oneOf)){
  const type=typeHint(input);
  if(type)input.type=type;
 }
 if(input.type==='object'&&input.additionalProperties&&Object.keys(input.additionalProperties).length===0){
  input.additionalProperties={type:['string','number','boolean','object','array','null']};
  input.description='Codex 配置键值。用 capabilities 查询固定版字段、类型及允许值。';
 }
}

function constrain(schema:Input,name:string){
 switch(name){
  case 'worker_project':schema.anyOf=projectSources;break;
  case 'worker_run':
   schema.anyOf=[requireFields('bundle'),requireFields('folder'),requireFields('inherit_from'),
    {required:['provider','classification'],properties:{classification:{enum:['public','sanitized']}}}];
   break;
  case 'worker_enqueue':schema.oneOf=enqueue;break;
  case 'worker_review':case 'worker_verify':schema.allOf=inspection;break;
  case 'assistant_create':schema.properties.expected_version.const=0;break;
  case 'worker_message':
   schema.if={not:{required:['delivery'],properties:{delivery:{const:'auto'}}}};
   schema.then={dependencies:writePair};
   break;
  case 'worker_components':
   schema.allOf=[when('action','register','name','packages','commands'),when('action','install','name')];
   break;
  case 'worker_queue':
   schema.allOf=[
    {if:{not:{required:['op'],properties:{op:{const:'jobs'}}}},then:requireFields('job_id')},
    {if:{anyOf:[requireFields('offset'),requireFields('limit')]},then:{properties:{op:{enum:['list','board']}}}},
    when('op','receipt','operation_id'),
    ...['edit','remove','clear','reorder'].map(op=>when('op',op,'operation_id','expected_version',
     ...op==='edit'?['message','message_id']:op==='remove'?['message_id']:op==='reorder'?['ids']:[]))
   ];
   break;
 }
}

// MCP requires an object at the root. Hoist repeated properties once and keep
// each branch's required fields and exact field set in the schema.
function describe(schema:z.ZodType,name:string):Tool['inputSchema']{
 const input=z.toJSONSchema(schema,{target:'draft-7',io:'input'}) as Input;
 delete input.$schema;
 const defaultOp=serviceDefaults.get(name);
 const inner=input.properties?.params??input;
 if(name==='assistant_config'){
  for(const row of inner.oneOf??inner.anyOf??[])if(row.properties.values)
   row.anyOf=[requireFields('values'),{required:['unset'],properties:{unset:{minItems:1}}}];
 }
 if(input.properties?.params)input.properties.params=combine(inner,defaultOp);
 const result=combine(input,defaultOp);
 constrain(result.properties?.params??result,name);
 if(schema===memory){
  result.anyOf=['assistant_id','project_id','job_id'].map(key=>({required:[key]}));
 }
 annotate(result);
 return result;
}
function combine(input:Input,defaultOp?:string):Tool['inputSchema']{
 const options:Input[]|undefined=input.oneOf??input.anyOf;
 if(!options)return input as Tool['inputSchema'];
 const properties:Input={},different=new Set<string>(),mergedDefs:Input={...(input.definitions??{})};
 for(const row of options){
  if(row.definitions)Object.assign(mergedDefs,row.definitions);
  for(const [name,value] of Object.entries(row.properties)){
   if(!Object.hasOwn(properties,name))properties[name]=structuredClone(value);
   else if(JSON.stringify(properties[name])!==JSON.stringify(value))different.add(name);
  }
 }
 for(const key of different){
  const variants=options.map(s=>s.properties[key]).filter(Boolean);
  const type=typeHint({anyOf:variants});
  const common=Object.fromEntries(Object.entries(variants[0]).filter(([key,value])=>
   variants.every(v=>JSON.stringify(v[key])===JSON.stringify(value))).map(([k,v])=>[k,structuredClone(v)]));
  properties[key]=variants.every(s=>s.const!==undefined)
   ?{type,enum:[...new Set(variants.map(s=>s.const))]}:{type,...common};
 }
 if(defaultOp&&properties.op)properties.op.default=defaultOp;
 const required:string[]=(options[0].required??[]).filter((k:string)=>options.every(s=>s.required?.includes(k))&&!(k==='op'&&defaultOp));
 const oneOf:Input[]=[],mergeable=new Map<string,Input>();
 for(const s of options){
  const branch:Input={propertyNames:{enum:Object.keys(s.properties)}};
  for(const key of ['oneOf','anyOf','allOf','not','if','then','dependencies'])if(s[key])branch[key]=s[key];
  const props:Input=Object.fromEntries(Object.entries(s.properties).filter(([name])=>different.has(name)));
  if(Object.keys(props).length)branch.properties=props;
  const own=(s.required??[]).filter((k:string)=>!required.includes(k)&&!(k==='op'&&s.properties.op?.const===defaultOp&&defaultOp));
  if(own.length)branch.required=own;
  // Empty selectors and default operations are distinct. Merge only
  // mandatory selector branches with the same fields and validation.
  const key=['op','view','action'].find(k=>props[k]?.const!==undefined&&
   (required.includes(k)||own.includes(k)));
  if(key){
   const signature=JSON.stringify({...branch,properties:{...props,[key]:true}});
   const existing=mergeable.get(signature);
   if(existing){
    const field=existing.properties[key];
    existing.properties[key]={enum:[...(field.enum??[field.const]),props[key].const]};
    continue;
   }
   mergeable.set(signature,branch);
  }
  oneOf.push(branch);
 }
 return {type:'object',properties,additionalProperties:false,oneOf,...(required.length?{required}:{}),...(Object.keys(mergedDefs).length?{definitions:mergedDefs}:{})};
}

type ToolHints={readOnlyHint:boolean,destructiveHint:boolean,idempotentHint:boolean,openWorldHint:boolean};
function toolAnnotations(name:string):ToolHints{
 const readOnlyLocal=new Set(['worker_wait','worker_wait_any','worker_panel','worker_list','assistant_list',
  'assistant_capabilities','worker_status','worker_events','worker_result','worker_usage','worker_diagnostics',
  'worker_handoff','worker_recover']);
 if(readOnlyLocal.has(name))return {readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false};
 if(name==='worker_discover'||name==='worker_health')
  return {readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:true};
 if(name==='worker_inspect'||name==='worker_review'||name==='worker_verify')
  return {readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:false};
 const destructive=new Set(['worker_collect','worker_control','worker_cancel','worker_close',
  'worker_message','worker_queue','worker_memory',
  'worker_admin','assistant_config','worker_permissions','worker_components','worker_images']);
 if(destructive.has(name))
  return {readOnlyHint:false,destructiveHint:true,idempotentHint:false,
   openWorldHint:['worker_admin','worker_components','worker_images','worker_message'].includes(name)};
 const external=new Set(['worker_run','worker_continue','worker_spawn','worker_batch','worker_enqueue']);
 return {readOnlyHint:false,destructiveHint:false,idempotentHint:false,openWorldHint:external.has(name)};
}

// Reuse identical nested schemas within this tool. Keep top-level fields
// concrete for clients that read types without resolving references.
function compactBranches(root:Input){
 const topRefs=new Map<string,string>();
 for(const [key,child] of Object.entries<Input>(root.properties??{})){
  if(!child||typeof child!=='object'||child.$ref||/[~/]/.test(key))continue;
  const sig=JSON.stringify(child),ref='#/properties/'+encodeURIComponent(key);
  if(sig.length>ref.length+12&&!topRefs.has(sig))topRefs.set(sig,ref);
 }
 const seen=new Map<string,{first:Input,key?:string}>();
 const visited=new WeakSet<object>();
 const definitions:Input={...(root.definitions??{})};
 const nextKey=()=>{
  let n=Object.keys(definitions).length;
  while(Object.hasOwn(definitions,String(n)))n++;
  return String(n);
 };
 function visit(node:Input,replace:boolean){
  if(!node||typeof node!=='object'||node.$ref||visited.has(node))return;
  visited.add(node);
  const signature=JSON.stringify(node);
  if(signature.length<28)return;
  if(replace){
   const top=topRefs.get(signature);
   if(top&&signature.length>top.length+12){
    for(const key of Object.keys(node))delete node[key];
    node.$ref=top;
    return;
   }
   const prior=seen.get(signature);
   if(prior){
    if(!prior.key){
     prior.key=nextKey();
     definitions[prior.key]={...prior.first};
     for(const key of Object.keys(prior.first))delete prior.first[key];
     prior.first.$ref='#/definitions/'+prior.key;
    }
    for(const key of Object.keys(node))delete node[key];
    node.$ref='#/definitions/'+prior.key;
    return;
   }
   seen.set(signature,{first:node});
  }
  for(const child of Object.values<Input>(node.properties??{}))visit(child,true);
  if(node.items)visit(node.items,true);
  for(const key of ['oneOf','anyOf','allOf'])
   node[key]?.forEach((child:Input)=>visit(child,true));
 }
 for(const child of Object.values<Input>(root.properties??{}))visit(child,false);
 root.oneOf?.forEach((row:Input)=>visit(row,false));
 if(Object.keys(definitions).length)root.definitions=definitions;
}

function intents(defs:Map<string,Definition>){
 const result=new Map<string,Intent>();
 const schema=(name:string)=>defs.get(name)!.schema;
 const shape=(name:string)=>asObject(schema(name)).shape;
 function group(name:string,description:string,key?:string,initial?:string){
  const routes=new Map<string,Route>();
  result.set(name,{description,key,initial,routes});
  return (choice:string,target:string,fields?:z.ZodRawShape,unwrap?:(v:Input)=>Input)=>{
   let input=fields?z.strictObject(fields):schema(target);
   if(key){
    const tag=z.literal(choice);
    input=z.strictObject({...asObject(input).shape,[key]:choice===initial?tag.optional():tag});
   }
   routes.set(choice,{target,schema:input,unwrap:unwrap??(key?(v:Input)=>{
    const {[key]:_,...args}=v;
    return args;
   }:undefined)});
  };
 }
 const discover=group('worker_discover','按 view 查询 list 站点、角色、任务、已登记 bundle 名称和占用详情，health 健康，assistants 助手，capabilities 能力。仅 health 显式指定 provider 时查询模型目录。','view','list');
 for(const [choice,target] of Object.entries({list:'worker_list',health:'worker_health',assistants:'assistant_list',capabilities:'assistant_capabilities'}))discover(choice,target);

 const spawn=group('worker_spawn','op=project 传 task 和 bundle，首次用 folder、provider。access 为 read/write/exec，selected_files 限范围，network 默认沿用授权。自定义用 spawn，批量 batch，排队 enqueue。副本见 worker_discover(view=list)。','op','spawn');
 for(const [op,target] of [['spawn','worker_spawn'],['batch','worker_batch'],['project','worker_project']]){
  spawn(op,target,{...shape(target),...write,expected_version:z.literal(0)});
 }
 spawn('enqueue','worker_enqueue');

 const wait=group('worker_wait','传 job_id 等指定任务或 job_ids 等任一任务，答复只回短摘。单任务传 after_event，多任务传 after_events（每项已读事件号）等新事件，不回正文。also_ready 提示其他已就绪或有新事件的任务，逐项核对并按各自 last_event 续读。超时不取消任务。');
 wait('one','worker_wait');wait('any','worker_wait_any');

 const inspect=group('worker_inspect','按 view 查 status 状态、events 增量事件、result 成果、usage 用量、diagnostics 诊断、review 或 verify 核验。result 默认 240 字，按需传 offset 和 limit（最多 2000 字），续读用 answer_page.next_offset 和原 reply。source 可选 answer、partial、previous。op=record 保存报告需版本和操作编号。','view','status');
 for(const view of ['status','events','result','usage','diagnostics','review','verify'])inspect(view,'worker_'+view);

 const msg=group('worker_message','自动追问传 job_id、message 和 delivery=auto 即可。自动排队、唤醒、核对回执。accepted 表示送达，queued 表示后台继续。delivery=draft 只排草稿。op=receipt 用返回的 operation_id 查投递，list 按 offset 和 limit 查消息短摘，jobs 查调度，edit、remove、clear 或 reorder 调整队列。同域项目可用 post 代 job_id 发短摘要，可选 to_job_id。post_many 用 to_job_ids 定向给 2–8 个任务。board 按 job_id 和 after_cursor 查阅，不自动投递。','op','send');
 msg('send','worker_message',shape('worker_message'));
 const [q,post,many,board]=(schema('worker_queue') as z.ZodUnion<z.ZodObject[]>).options.map(s=>s.shape);
 const job={job_id:shape('worker_status').job_id};
 msg('post','worker_queue',post,v=>v);
 msg('post_many','worker_queue',many,v=>v);
 msg('board','worker_queue',board,v=>v);
 for(const [op,fields] of Object.entries({list:{...job,offset:q.offset,limit:q.limit},receipt:{...job,operation_id:write.operation_id},jobs:{},edit:{...job,...write,message_id:q.message_id.unwrap(),message:q.message.unwrap()},
  remove:{...job,...write,message_id:q.message_id.unwrap()},clear:{...job,...write},reorder:{...job,...write,ids:q.ids.unwrap()}}))
  msg(op,'worker_queue',fields,v=>v);

 const control=group('worker_control','按 op 查 status、暂停、恢复、取消或交接。retry_mode 可选 continuous/limited/off，stop_retry 保留终端。sync 在自动授权整目录内新增和刷新未改副本，保留冲突和删除。render 传 params={op,job_id,...}。未知结果先核对。','op','status');
 control('status','worker_control',job);
 control('stop_retry','worker_control',{...job,operation_id:write.operation_id.optional(),expected_version:write.expected_version.optional()},v=>v);
 control('retry_mode','worker_control',{...job,...retryFields,operation_id:write.operation_id.optional(),expected_version:write.expected_version.optional()},v=>v);
 control('render','worker_render',{params:schema('worker_render')},v=>v.params);
 control('sync','worker_control',{...job,...write},v=>v);
 for(const op of ['pause','resume','retry','cancel','close','compact','checkpoint','recover','handoff']){
  const target='worker_'+op;
  control(op,target,legacyWrites.has(target)?{...shape(target),...write}:undefined);
 }

 group('worker_panel','获取本机工作台地址。仅本人可确认、接管或批准权限。')('panel','worker_panel');
 const admin=group('worker_admin','按 area 选择 create、config、permissions、extensions、components 或 images，参数放 params。镜像缺工具用 images 的 ensure，原 operation_id 查 status，完成后传 compute 给 worker_run。','area');
 for(const [area,target] of Object.entries({create:'assistant_create',config:'assistant_config',permissions:'worker_permissions',
  extensions:'worker_extensions',components:'worker_components',images:'worker_images'})){
  const params=area==='components'?z.discriminatedUnion('action',[
   z.strictObject({action:z.enum(['list','check'])}),
   z.strictObject({action:z.literal('register'),name:componentArgs.name.unwrap(),packages:componentArgs.packages.unwrap(),commands:componentArgs.commands.unwrap(),...write,expected_version:z.literal(0)}),
   z.strictObject({action:z.literal('install'),name:componentArgs.name.unwrap(),...write,expected_version:z.literal(0)}),
   z.strictObject({action:z.literal('rollback'),...write,expected_version:z.literal(0)})
  ]):schema(target);
  admin(area,target,{params},v=>v.params);
 }
 group('worker_memory','按 op 查询或维护私有记忆，指定 assistant_id、project_id 或 job_id。新增版本为 0，批量清理仅限本人工作台。')('memory','worker_memory');
 for(const name of ['worker_run','worker_continue','worker_collect'])
  group(name,defs.get(name)!.description)(name,name);
 return result;
}

// Keep only definitions, never request data. Resolve both public aliases
// and internal handler names back to an advertised invocation for errors.
type RepairShape={name:string,schema:z.ZodType,input:Input};
const repairSchemas=new Map<boolean,(stage:string,raw:Input)=>RepairShape|undefined>();
export function repairShape(stage:string,raw:Input,full:boolean){
 return repairSchemas.get(full)?.(stage,raw);
}
export function registry(definitions:Map<string,Definition>,full:boolean){
 const groups=full?undefined:intents(definitions);
 repairSchemas.set(full,(stage,raw)=>{
  if(!groups){
   const project=stage==='worker_project'||stage==='worker_spawn'&&raw.op==='project';
   const schema=definitions.get(project?'worker_project':stage)?.schema;
   if(!schema)return;
   return {name:project?'worker_spawn':stage,schema:project?asObject(schema).extend({op:z.literal('project')}):schema,input:raw};
  }
  for(const [name,group] of groups){
   const key=group.key,publicName=name===stage;
   const routes=[...group.routes].filter(([,r])=>publicName||r.target===stage);
   if(!routes.length)continue;
   const selected=key?raw[key]:(raw.job_ids===undefined?'one':'any');
   const [choice,route]=routes.find(([op])=>op===selected)??routes.find(([op])=>op===group.initial)??routes[0];
   const input=!publicName&&name==='worker_admin'?{params:raw}:raw;
   return {name,schema:route.schema,input:key?{...input,[key]:choice}:input};
  }
 });
 let tools:Tool[]|undefined;
 const build=():Tool[]=>{
  if(!groups)return [...definitions].filter(([name])=>name!=='worker_project').map(([name,d])=>{
   const tool:Tool={name,description:d.description,inputSchema:describe(d.schema,name),annotations:toolAnnotations(name)};
   // Keep the original full-profile names. The workspace shortcut is a
   // branch of worker_spawn in both profiles, with the same strict validator.
   if(name==='worker_spawn'){
    const project=definitions.get('worker_project')!;
    const branch=asObject(project.schema).extend({op:z.literal('project')});
    tool.inputSchema=combine({oneOf:[tool.inputSchema,describe(branch,'worker_project')]});
    tool.description+=' op=project '+project.description;
    compactBranches(tool.inputSchema);
   }
   return tool;
  });
  return [...groups].map(([name,d])=>{
   const rows=[...d.routes.values()].map(r=>{
    // The public selector below already specifies the exact queue fields.
    // Full-profile worker_queue instead publishes its own nested constraints.
    const target=r.target==='worker_queue'||r.target==='worker_verify'||r.target==='worker_review'?'':r.target;
    return describe(r.schema,target);
   });
   const inputSchema=rows.length===1?rows[0]:combine({oneOf:rows});
   const props=inputSchema.properties as Input;
   if(name==='worker_spawn'){
    // The same job fields apply to direct, batched and queued jobs. Keep
    // one copy of the large nested schemas in the wire description.
    props.jobs.items={$ref:'#/properties/job'};
    for(const [key,field] of Object.entries(props.job.properties)){
     if(JSON.stringify(field)===JSON.stringify(props[key])&&JSON.stringify(field).length>70)
      props.job.properties[key]={$ref:'#/properties/'+key};
    }
   }
   if(name==='worker_admin'){
    const fields:Input={};
    for(const row of rows)for(const [key,field] of Object.entries<Input>((row.properties as Input).params.properties)){
     const summary=fields[key]??={type:typeHint(field)};
     if(field.enum)summary.enum=[...new Set([...(summary.enum??[]),...field.enum])];
    }
    props.params={type:'object',properties:fields,additionalProperties:false};
   }
   if(name==='worker_inspect')inputSchema.allOf=inspection;
   compactBranches(inputSchema);
   if(d.key&&d.initial)(inputSchema.properties as Input)[d.key].default=d.initial;
   return {name,description:d.description,inputSchema,annotations:toolAnnotations(name)};
  });
 };
 function resolve(name:string,raw:Input){
  if(!groups){
   if(name==='worker_spawn'&&raw.op==='project'){
    const {op:_,...args}=raw;
    return {target:'worker_project',args};
   }
   if(name==='worker_project'||!definitions.has(name))fail('未知工具，请核对 tools/list');
   return {target:name,args:raw};
  }
  const group=groups.get(name)??fail('当前入口未列出此工具，请查询 tools/list。原独立工具可由本人设置 RELAY_MCP_PROFILE=full 后重启。');
  const key=group.key;
  const choice=key?z.object({[key]:selector([...group.routes.keys()])}).parse({[key]:raw[key]===undefined?group.initial:raw[key]})[key]:
    name==='worker_wait'?(raw.job_ids===undefined?'one':'any'):[...group.routes.keys()][0];
  const route=group.routes.get(choice)!;
  const defaultOp=serviceDefaults.get(route.target);
  const input=defaultOp&&name==='worker_admin'&&raw.params&&typeof raw.params==='object'&&!Array.isArray(raw.params)&&raw.params.op===undefined?
   {...raw,params:{...raw.params,op:defaultOp}}:name==='worker_memory'&&raw.op===undefined?{...raw,op:'list'}:raw;
  checkDiscriminator(route.target,input,name==='worker_admin');
  const parsed=route.schema.parse(input) as Input;
  return {target:route.target,args:route.unwrap?.(parsed)??parsed};
 }
 return {list:()=>tools??=build(),resolve,has:(name:string)=>(groups??definitions).has(name)};
}
