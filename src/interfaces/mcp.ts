import {z} from 'zod';
import type {Tool} from '@modelcontextprotocol/sdk/types.js';
import {legacyWrites} from './legacy.js';
import {write,serviceDefaults,checkDiscriminator,memory} from './service-schemas.js';
import {componentArgs} from '../components.js';
import {fail} from '../core/errors.js';

type Input=Record<string,any>;
export type Definition={schema:z.ZodType,description:string,run:(raw:Input,extra:any)=>Promise<any>};
type Route={target:string,schema:z.ZodType,unwrap?:(input:Input)=>Input};
type Intent={description:string,key?:string,initial?:string,routes:Map<string,Route>};
const asObject=(s:z.ZodType)=>s as z.ZodObject;
const selector=(values:string[])=>z.enum(values as [string,...string[]]);

// MCP requires an object at the root. Hoist repeated properties once and keep
// each branch's required fields and exact field set in the schema.
function describe(schema:z.ZodType,defaultOp?:string):Tool['inputSchema']{
 const input=z.toJSONSchema(schema,{target:'draft-7',io:'input'}) as Input;
 delete input.$schema;
 if(input.properties?.params)input.properties.params=combine(input.properties.params);
 const result=combine(input,defaultOp);
 if(schema===memory){
  result.anyOf=['assistant_id','project_id','job_id'].map(key=>({required:[key]}));
 }
 return result;
}
function combine(input:Input,defaultOp?:string):Tool['inputSchema']{
 const options:Input[]|undefined=input.oneOf??input.anyOf;
 if(!options)return input as Tool['inputSchema'];
 const properties:Input={},different=new Set<string>();
 for(const row of options)for(const [name,value] of Object.entries(row.properties)){
  if(!Object.hasOwn(properties,name))properties[name]=value;
  else if(JSON.stringify(properties[name])!==JSON.stringify(value))different.add(name);
 }
 for(const key of different){
  const variants=options.map(s=>s.properties[key]).filter(Boolean);
  properties[key]=variants.every(s=>s.const!==undefined)
   ?{type:variants[0].type,enum:[...new Set(variants.map(s=>s.const))]}:{};
 }
 if(defaultOp&&properties.op)properties.op.default=defaultOp;
 const oneOf=options.map(s=>{
  const branch:Input={propertyNames:{enum:Object.keys(s.properties)}};
  const props=Object.fromEntries(Object.entries(s.properties).filter(([name])=>different.has(name)));
  if(Object.keys(props).length)branch.properties=props;
  const required=(s.required??[]).filter((k:string)=>!(k==='op'&&s.properties.op?.const===defaultOp&&defaultOp));
  if(required.length)branch.required=required;
  return branch;
 });
 return {type:'object',properties,additionalProperties:false,oneOf};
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

 const spawn=group('worker_spawn','op=project 一键派单，已有工作区传 bundle 和 task，首次传 folder、provider 和 task，工作台一次确认后沿用。授权内可自主派单，access 选 read、write 或 exec，selected_files 在首次导入时限定工作区，复用时可进一步缩小本单范围。新项目默认关闭搜索，已有项目沿用授权，network 选 public-search 或 disabled。可加 capacity 设置 files、file_mib、total_mib。op=spawn 自定义任务，batch 提交 jobs，enqueue 排队。副本查 worker_discover(view=list) 的 bundles。错误见 issues。','op','spawn');
 for(const [op,target] of [['spawn','worker_spawn'],['batch','worker_batch'],['project','worker_project']]){
  spawn(op,target,{...shape(target),...write,expected_version:z.literal(0)});
 }
 spawn('enqueue','worker_enqueue');

 const wait=group('worker_wait','传 job_id 等待指定任务，或传 job_ids 等待任意任务。可传 after_event 续等。超时不取消任务。');
 wait('one','worker_wait');wait('any','worker_wait_any');

 const inspect=group('worker_inspect','按 view 查 status 状态、events 增量事件、result 成果、usage 用量、diagnostics 诊断、review 或 verify 核验。op=record 保存报告需版本和操作编号。','view','status');
 for(const view of ['status','events','result','usage','diagnostics','review','verify'])inspect(view,'worker_'+view);

 const msg=group('worker_message','op=send 追问。auto 或 commands 工作区优先传 delivery=auto，运行中直接补充，休眠或保存结束后在原任务继续。upgrade_pending=true 表示本轮答复后自动切换新版，请等回执。delivery=draft 只排队。op=receipt 用 job_id 和原 operation_id 查送达状态，accepted 才是已送达。list 查看队列，jobs 查调度队列，edit、remove、clear 或 reorder 调整队列。','op','send');
 msg('send','worker_message',{...shape('worker_message'),...write});
 const q=shape('worker_queue'),job={job_id:shape('worker_status').job_id};
 for(const [op,fields] of Object.entries({list:job,receipt:{...job,operation_id:write.operation_id},jobs:{},edit:{...job,...write,message_id:q.message_id.unwrap(),message:q.message.unwrap()},
  remove:{...job,...write,message_id:q.message_id.unwrap()},clear:{...job,...write},reorder:{...job,...write,ids:q.ids.unwrap()}}))
  msg(op,'worker_queue',fields,v=>v);

 const control=group('worker_control','按 op 查 status，sync 仅将已授权整份目录的自动工作区新增文件加入当前副本，不覆盖已有文件。也可 pause、resume、retry、cancel、close、compact、checkpoint、recover 或 handoff。恢复不重放未知结果。','op','status');
 control('status','worker_control',job);
 control('sync','worker_control',{...job,...write},v=>v);
 for(const op of ['pause','resume','retry','cancel','close','compact','checkpoint','recover','handoff']){
  const target='worker_'+op;
  control(op,target,legacyWrites.has(target)?{...shape(target),...write}:undefined);
 }

 group('worker_panel','获取本机工作台地址。仅本人可确认、接管或批准权限。')('panel','worker_panel');
 const admin=group('worker_admin','按 area 管理 create 新助手、config 配置、permissions 权限申请、extensions 扩展预览、components 系统组件。参数放在 params。','area');
 for(const [area,target] of Object.entries({create:'assistant_create',config:'assistant_config',permissions:'worker_permissions',
  extensions:'worker_extensions',components:'worker_components'})){
  const params=area==='components'?z.discriminatedUnion('action',[
   z.strictObject({action:z.enum(['list','check'])}),
   z.strictObject({action:z.literal('register'),name:componentArgs.name.unwrap(),packages:componentArgs.packages.unwrap(),commands:componentArgs.commands.unwrap(),...write,expected_version:z.literal(0)}),
   z.strictObject({action:z.literal('install'),name:componentArgs.name.unwrap(),...write,expected_version:z.literal(0)}),
   z.strictObject({action:z.literal('rollback'),...write,expected_version:z.literal(0)})
  ]):schema(target);
  admin(area,target,{params},v=>v.params);
 }
 group('worker_memory','按 op 查询或维护私有记忆，指定 assistant_id、project_id 或 job_id。新增版本为 0，批量清理仅限本人工作台。')('memory','worker_memory');
 return result;
}

export function registry(definitions:Map<string,Definition>,full:boolean){
 const groups=full?undefined:intents(definitions);
 let tools:Tool[]|undefined;
 const build=():Tool[]=>{
  if(!groups)return [...definitions].filter(([name])=>name!=='worker_project').map(([name,d])=>{
   const tool={name,description:d.description,inputSchema:describe(d.schema,serviceDefaults.get(name))};
   // Keep the original 35 full-profile names. The workspace shortcut is a
   // branch of worker_spawn in both profiles, with the same strict validator.
   if(name==='worker_spawn'){
    const project=definitions.get('worker_project')!;
    const branch=asObject(project.schema).extend({op:z.literal('project')});
    tool.inputSchema=combine({oneOf:[tool.inputSchema,describe(branch)]});
    tool.description+=' op=project '+project.description;
   }
   return tool;
  });
  return [...groups].map(([name,d])=>{
   const rows=[...d.routes.values()].map(r=>describe(r.schema,serviceDefaults.get(r.target)));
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
    const enqueue=(inputSchema.oneOf as Input[]).find(branch=>branch.properties.op.const==='enqueue')!;
    enqueue.oneOf=[
     {required:['job'],properties:{expected_version:{const:0}},not:{anyOf:[{required:['job_id']},{required:['message']}]}},
     {required:['job_id','message'],not:{required:['job']}}
    ];
   }
   if(name==='worker_admin')props.params={type:'object'};
   if(name==='worker_inspect'){
    inputSchema.allOf=[
     {if:{required:['op'],properties:{op:{const:'record'}}},then:{required:['operation_id','expected_version']}},
     {if:{required:['op'],properties:{op:{const:'get'}}},then:{required:['event']}}
    ];
   }
   if(d.key&&d.initial)(inputSchema.properties as Input)[d.key].default=d.initial;
   return {name,description:d.description,inputSchema};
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
  const input=name==='worker_memory'&&raw.op===undefined?{...raw,op:'list'}:raw;
  checkDiscriminator(route.target,input,name==='worker_admin');
  const parsed=route.schema.parse(input) as Input;
  return {target:route.target,args:route.unwrap?.(parsed)??parsed};
 }
 return {list:()=>tools??=build(),resolve,has:(name:string)=>(groups??definitions).has(name)};
}
