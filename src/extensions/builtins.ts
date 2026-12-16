import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {diffLines} from 'diff';
import {z} from 'zod';
import {fail,textFile} from '../task-policy.js';
import {bindAdapter,type Adapter} from './adapters.js';
import {defineManifest,read} from './index.js';
import {approval,hashBytes} from './receipts.js';

const sha=z.string().regex(/^[0-9a-f]{64}$/);
const count=z.int().nonnegative();
const selected=z.strictObject({sha256:sha});
const facts=z.strictObject({
 bytes:count,sha256:sha,format:z.enum(['text','binary','large','glb','png']),
 lines:count.optional(),json:z.enum(['valid','invalid']).optional(),width:count.optional(),height:count.optional(),
 glb_version:count.optional(),length_matches:z.boolean().optional()
});
const changes=z.strictObject({before_bytes:count,after_bytes:count,delta_bytes:z.int(),
 added:count.optional(),removed:count.optional(),summary:z.enum(['text','binary','large','limited'])});
const summary=z.strictObject({files:count,skipped:count,exclusions:z.boolean(),test_exit_zero:z.boolean()});
const report=summary.extend({review_files:z.boolean(),review_tests:z.boolean()});
type Guard=Parameters<Adapter<unknown,unknown>['run']>[1];
type Material={data:Buffer,json:boolean,before?:Buffer};
type Context={assistant_id:string,provider:string,project:string};
type Source=(guard:Guard)=>Material;

// Deterministic, read-only processors. Only the host resolves the selected
// file. The in-memory MCP connection cannot choose a path or call other tools.
function inspectFile({data,json}:Material):z.infer<typeof facts>{
 const base={bytes:data.length,sha256:hashBytes(data)};
 if(data.length>=12&&data.readUInt32LE(0)===0x46546c67)
  return {...base,format:'glb',glb_version:data.readUInt32LE(4),length_matches:data.readUInt32LE(8)===data.length};
 if(data.length>=24&&data.subarray(0,8).toString('hex')==='89504e470d0a1a0a'&&data.readUInt32BE(12)===0x49484452)
  return {...base,format:'png',width:data.readUInt32BE(16),height:data.readUInt32BE(20)};
 if(data.length>2097152)return {...base,format:'large'};
 const text=textFile(data);
 if(text===undefined)return {...base,format:'binary'};
 let lines=text.length&&!text.endsWith('\n')?1:0;
 for(let i=0;i<text.length;i++)if(text.charCodeAt(i)===10)lines++;
 const output:z.infer<typeof facts>={...base,format:'text',lines};
 if(json){try{JSON.parse(text);output.json='valid'}catch{output.json='invalid'}}
 return output;
}
async function inspectMcp(args:z.infer<typeof selected>,guard:Guard,source:Source){
 const [local,remote]=InMemoryTransport.createLinkedPair();
 const server=new McpServer({name:'relay-returned-file',version:'1.0.0'});
 const client=new Client({name:'relay-workbench',version:'2.0.2'});
 const name='file_info';
 server.registerTool(name,{inputSchema:selected,annotations:{readOnlyHint:true,openWorldHint:false}},
  async input=>{
   guard.assertActive();
   if(input.sha256!==args.sha256)fail('文件选择有变化');
   const result=inspectFile(source(guard));
   if(result.sha256!==args.sha256)fail('文件摘要有变化');
   guard.assertActive();
   return {content:[{type:'text',text:JSON.stringify(result)}]};
  });
 try{
  await server.connect(remote);
  await client.connect(local,{signal:guard.signal});
  guard.assertActive();
  const result=await client.callTool({name,arguments:args},undefined,{signal:guard.signal});
  if(result.isError||!Array.isArray(result.content)||result.content.length!==1||result.content[0].type!=='text')
   fail('文件检查未返回有效结果');
  return facts.parse(JSON.parse(result.content[0].text));
 }finally{await Promise.allSettled([client.close(),server.close()])}
}
function compareFile({data,before=Buffer.alloc(0)}:Material):z.infer<typeof changes>{
 const base={before_bytes:before.length,after_bytes:data.length,delta_bytes:data.length-before.length};
 if(data.length+before.length>600000)return {...base,summary:'large'};
 const left=textFile(before),right=textFile(data);
 if(left===undefined||right===undefined)return {...base,summary:'binary'};
 const diff=diffLines(left,right,{timeout:200,maxEditLength:2000});
 if(!diff)return {...base,summary:'limited'};
 let added=0,removed=0;
 for(const line of diff){
  if(line.added)added+=line.count;
  if(line.removed)removed+=line.count;
 }
 return {...base,summary:'text',added,removed};
}
function delivery(input:z.infer<typeof summary>){
 return {...input,review_files:input.exclusions||input.skipped>0,review_tests:!input.test_exit_zero};
}

// A build which changes the embedded processor needs a new registration and
// permission. The signed input is executable implementation text plus pins,
// never a filename or code supplied in an extension manifest.
function builtin(id:string,kind:'mcp'|'plugin'|'hook',tool:string,operation:string,purpose:string,
 title:string,description:string,dependencies:string[],methods:Function[]){
 const artifact=Buffer.from(JSON.stringify([id,kind,tool,operation,purpose,dependencies,
  methods.map(fn=>Function.prototype.toString.call(fn))]));
 const sha256=hashBytes(artifact);
 const spec=defineManifest({id,kind,source:'relay-workers/builtin',version:'1.0.0-'+sha256.slice(0,12),
  sha256,description,dependencies,permissions:[operation],tools:[tool],environment:['local'],
  components:[tool],timeoutMs:5000,concurrency:2});
 return {...spec,id,kind,tool,operation,purpose,title,dependencies,artifact};
}
const inspector=builtin('relay.file-info','mcp','file_info','read','inspect-result','检查回收文件',
 '仅在本机读取所选回收文件。检查大小、摘要、文本行数、JSON 语法或 PNG、GLB 文件头。',
 ['@modelcontextprotocol/sdk@1.32.2'],[inspectMcp,inspectFile,textFile,hashBytes]);
const comparison=builtin('relay.line-diff','plugin','line_diff','compare','compare-result','统计文件变更',
 '仅比较所选回收文件和本次任务中同名的起始副本。统计字节和增删行数，不打开原项目。',
 ['diff@9.0.0'],[compareFile,textFile]);
const hook=builtin('relay.delivery-note','hook','after_save','summarize','summarize-result','回收后提醒',
 '每次收到该项目的完整答复后，在本机汇总变更数、未回收提示和退出码证据。不读正文，不改变验收结果。',
 [],[delivery]);
const builtins=[inspector,comparison,hook];
export const catalog=builtins.map(({id,manifest,title,digest,purpose})=>({id,manifest,title,digest,purpose}));
export function builtinScope(context:Context,id:string){
 const spec=builtins.find(b=>b.id===id)??fail('未知本机工具');
 return {project:context.project,provider:context.provider,source:spec.kind,tool:id,operation:spec.operation,
  resource:spec.tool,purpose:spec.purpose,digest:spec.digest};
}
export function approvedBuiltin(context:Context,id:string){
 const scope=builtinScope(context,id);
 const entry=read(context.assistant_id).data.find(e=>e.manifest.id===id);
 if(!entry?.enabled||entry.digest!==scope.digest||!entry.generation)fail('请先登记并启用当前版本的本机工具');
 return {digest:entry.digest,generation:entry.generation,grant:approval(context.assistant_id,scope)};
}
export async function runBuiltin(context:Context,id:string,sha256:string,source:Source){
 const spec=builtins.find(b=>b.id===id)??fail('未知本机工具');
 approvedBuiltin(context,id);
 const ctx={...context,purpose:spec.purpose};
 if(spec===inspector)return bindAdapter(ctx,{...spec,input:selected,output:facts,
  run:(args,guard)=>inspectMcp(args,guard,source)})({sha256});
 if(spec===comparison)return bindAdapter(ctx,{...spec,input:selected,output:changes,
  run:(args,guard)=>{
   guard.assertActive();
   const material=source(guard);
   if(hashBytes(material.data)!==args.sha256)fail('文件有变化');
   return compareFile(material);
  }})({sha256});
 fail('只能手动检查文件或统计变更');
}
export async function afterSave(context:Context,input:z.infer<typeof summary>){
 const entry=read(context.assistant_id).data.find(e=>e.manifest.id===hook.id);
 if(!entry?.enabled||entry.digest!==hook.digest)return;
 try{approvedBuiltin(context,hook.id)}catch{return}
 return bindAdapter({...context,purpose:hook.purpose},{...hook,input:summary,output:report,
  run:(value,guard)=>{guard.assertActive();return delivery(value)}})(input);
}
