// Local owner commands. They are deliberately absent from the MCP tool list.
// Each approval creates an isolated link. Neither the user's client settings
// nor a preexisting custom policy is opened for writing.
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {parseArgs} from 'node:util';
import {fileURLToPath} from 'node:url';
import {AccessError,checkMode,development,inspectionTools,linkRoot,readPolicy,targetSchema} from './access.mjs';
import {adapters,snippet} from './formats.mjs';
import {snapshotBundle} from './copy.mjs';
import {WorkerError} from '../../src/core/errors.ts';
import {verifyTarget} from './runtime.mjs';

const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const filenames={
  cursor:'.cursor/mcp.json',codex:'config.toml','codex-cli':'config.toml','claude-code':'.mcp.json',
  deepseek:'relay.cordis.yml',agy:'workspace/.agents/mcp_config.json',opencode:'opencode.jsonc',api:'launch.json'
};
const status=['worker_status','worker_wait','worker_events'];
const read=[...status,'worker_result'];
const reply=[...read,'worker_message'];
const manage=[...reply,'worker_cancel'];
const presets={status,read,reply,manage,dispatch:[...manage,'worker_spawn'],inspect:inspectionTools};
const descriptions={
  status:'仅进度和事件，不含答复正文',
  read:'进度、事件和文字答复',
  reply:'读取文字答复，允许追加待确认内容和排队追问',
  manage:'读取文字答复、排队追问和取消此任务',
  dispatch:'独立创建公开文字任务，仅能管理由此入口创建的任务',
  inspect:'仅此任务的进度、用量和诊断，不含答复正文、其他任务、站点汇总或写权限'
};
const write=(file,data)=>fs.writeFileSync(file,data,{mode:0o600,flag:'wx',flush:true});
function fail(message){throw new AccessError('ARGUMENTS',message)}

function input(argv){
  let parsed;
  try {
    parsed=parseArgs({args:argv,allowPositionals:true,options:{
      mode:{type:'string'},job:{type:'string'},access:{type:'string'},
      provider:{type:'string'},model:{type:'string'},
      bundle:{type:'string'},copy:{type:'string'},'command-review':{type:'boolean'},'expect-copy':{type:'string'},
      confirm:{type:'boolean',default:false}
    },tokens:true});
  } catch {fail('请核对参数，可用 help 查看用法。')}
  const flags=parsed.tokens.filter(t=>t.kind==='option').map(t=>t.name);
  const {positionals:[action,key],values}=parsed;
  if (flags.length!==new Set(flags).size || parsed.positionals.length!==(action==='links'?1:2) ||
      (values.mode!==undefined&&!['demo','live'].includes(values.mode))) fail('请逐项指定入口、模式和范围，不能重复参数。');
  if(values.mode===undefined){
    if(!development&&action==='prepare')fail('请明确指定 --mode live，在本机核对授权目标。');
    values.mode=development?'demo':'live';
  }
  checkMode(values.mode);
  const hasTarget=values.provider!==undefined||values.model!==undefined;
  const withCopy=['bundle','copy','command-review','expect-copy'].some(k=>values[k]!==undefined);
  if(withCopy&&(action!=='prepare'||values.mode!=='live'||values.access!=='dispatch'||
      !/^[A-Za-z0-9_-]{1,64}$/.test(values.bundle??'')||!['read','write','exec'].includes(values.copy)||
      values['command-review']&&values.copy!=='exec'||values['expect-copy']!==undefined&&!/^[0-9a-f]{64}$/.test(values['expect-copy'])))
    fail('固定副本需 --mode live --access dispatch --bundle 材料包编号 --copy read|write|exec。只有 exec 可加 --command-review。');
  if(action==='prepare'){
    if (!adapters.includes(key)) fail('可选入口有 '+adapters.join('、'));
    const access=values.access??'status';
    if (!Object.hasOwn(presets,access)) fail('可选范围有 '+Object.keys(presets).join('、'));
    if (access==='dispatch'?values.job!==undefined:!uuid.test(values.job??'')) {
      fail('共享任务请指定 --job 和完整任务编号。仅新建任务时用 --access dispatch，不附已有任务。');
    }
    if(access==='dispatch'){
      if(!targetSchema.omit({destination:true}).safeParse(values).success)
        fail('请在工作台登记交互站点和模型，再指定 --provider my-provider --model your-model-id。');
    }else if(hasTarget)fail('已有任务直接读取原站点和模型，请移除 --provider 和 --model。');
    return {action,key,access,...values};
  }
  if(hasTarget||values.job!==undefined||values.access!==undefined ||
     (action==='revoke'?!uuid.test(key):action!=='links'||values.confirm))fail('请指定有效的入口编号和模式。');
  return {action,key,...values};
}

function checkFolder(folder,create=false){
  if(create)fs.mkdirSync(folder,{recursive:true,mode:0o700});
  const stat=fs.lstatSync(folder);
  if(!stat.isDirectory() || (process.platform!=='win32' &&
    (stat.uid!==process.getuid()||(stat.mode&0o022)!==0))){
    throw new AccessError('POLICY','请核对本机授权目录归属和写入权限。');
  }
}
function describe(mode,id){
  const folder=path.join(linkRoot(mode),id);
  checkFolder(folder);
  const policy=path.join(folder,'policy.json');
  const {saved}=readPolicy(policy);
  const key=Object.keys(saved.entries)[0], entry=saved.entries[key];
  if(saved.mode!==mode || saved.link_id!==id)throw new AccessError('POLICY','本机授权记录不匹配。');
  const config=path.join(folder,filenames[entry.adapter]);
  const revoked=fs.existsSync(path.join(folder,'revoked'));
  const result={link_id:id,mode,entry:key,tools:entry.tools,job_id:entry.jobs[0]??null,revoked,policy,config,
    provider:entry.provider,model:entry.model,destination:entry.destination};
  if(entry.copy)Object.assign(result,{workspace:'isolated-copy',level:entry.copy.level,command_review:entry.copy.command_review,
    file_count:entry.copy.files.length,copy_binding:entry.copy.binding});
  if(saved.version!==3&&saved.version!==4)return {...result,matches_current:false,needs_reauthorization:true};
  if(revoked)return result;
  try {
    const expected=snippet({...entry,name:key,mode,policy},process.execPath,fileURLToPath(import.meta.url));
    const info=fs.lstatSync(config);
    result.matches_current=info.isFile() && info.nlink===1 && info.size===Buffer.byteLength(expected) &&
      fs.realpathSync.native(config)===path.join(fs.realpathSync.native(folder),filenames[entry.adapter]) &&
      fs.readFileSync(config,'utf8')===expected;
    if(!result.matches_current)return result;
    if(entry.adapter==='agy')result.workspace=path.join(folder,'workspace');
    if(entry.adapter==='codex'||entry.adapter==='codex-cli'){
      result.override='mcp_servers.relay-restricted={ '+expected.trim().split('\n').slice(1).join(', ')+' }';
    }
  } catch {
    result.matches_current=false;
  }
  return result;
}

export async function links(argv,modulePath){
  const options=input(argv);
  const {action,mode,access,key,job,confirm,provider,model}=options;
  const root=linkRoot(mode);
  if(action==='prepare'){
    const tools=presets[access];
    const verified=await verifyTarget({mode,name:key},job,provider,model);
    const target=targetSchema.parse(verified);
    let copy,bytes;
    if(options.copy){
      try{({copy,bytes}=snapshotBundle(options.bundle,options.copy,!!options['command-review']))}
      catch(e){throw new AccessError('COPY',e instanceof WorkerError?e.message:'请检查本机 inbox 材料包编号、文件和过滤规则。副本须至少包含一个文件。')}
      if(options['expect-copy']&&options['expect-copy']!==copy.binding)
        throw new AccessError('COPY','文件清单或内容已变化，请重新预览后再授权。');
    }
    const scope={mode,entry:key,job_id:job??null,access,tools,
      description:copy?'仅使用指定的副本派单。答复可能包含所选文件内容，确认前请核对客户端和模型去向。':descriptions[access],
      ...verified,workspace:copy?'isolated-copy':'text',network:'disabled',
      ...(copy?{bundle:copy.bundle,level:copy.level,file_count:copy.files.length,files:copy.files,bytes,
        copy_binding:copy.binding,command_review:copy.command_review}:{}),
      confirmation:'首次执行由本人在本机工作台确认。不会写入外部客户端设置。'};
    if(!confirm)return {...scope,preview:true,next:'核对范围后在原命令末尾加 '+(copy&&!options['expect-copy']?'--expect-copy '+copy.binding+' ':'')+'--confirm。'};
    const id=randomUUID(), folder=path.join(root,id), stage=path.join(root,'.pending-'+id);
    const policy=path.join(folder,'policy.json');
    const entry={adapter:key,tools,jobs:job?[job]:[],...target,...(copy?{copy}:{}),...(access==='inspect'?{inspect:true}:{})};
    let config;
    try {config=snippet({...entry,policy,name:key,mode},process.execPath,modulePath)}
    catch {throw new AccessError('PATH','请使用没有模板和控制字符的本机安装目录。')}
    try {
      checkFolder(path.dirname(root),true);
      checkFolder(root,true);
      fs.mkdirSync(stage,{mode:0o700});
      try {
        write(path.join(stage,'policy.json'),JSON.stringify({version:copy?4:3,mode,link_id:id,entries:{[key]:entry}},null,2)+'\n');
        const output=path.join(stage,filenames[key]);
        fs.mkdirSync(path.dirname(output),{recursive:true,mode:0o700});
        write(output,config);
        fs.renameSync(stage,folder);
      } finally {if(fs.existsSync(stage))fs.rmSync(stage,{recursive:true,force:true})}
    } catch {throw new AccessError('STORAGE','本机授权目录不可用。请先用 links 核对现有记录。')}
    return {...scope,...describe(mode,id),verified,preview:false,
      next:'请在本机按客户端说明选用 config 文件。撤销用 revoke '+id+' --mode '+mode+' --confirm。'};
  }
  if(!fs.existsSync(root)){
    if(action==='links')return [];
    fail('未在指定模式找到该授权。');
  }
  checkFolder(path.dirname(root));
  checkFolder(root);
  if(action==='links')return fs.readdirSync(root).filter(name=>uuid.test(name)).sort().map(id=>describe(mode,id));
  if(!fs.existsSync(path.join(root,key)))fail('请核对授权编号和模式。');
  const record=describe(mode,key);
  if(!confirm)return {...record,preview:true,next:'核对编号后在原命令末尾加 --confirm。'};
  if(!record.revoked){
    try {write(path.join(root,key,'revoked'),'revoked\n')}
    catch(error){if(error.code!=='EEXIST')throw new AccessError('STORAGE','撤销失败，请检查本机授权目录。')}
  }
  return {...describe(mode,key),preview:false,next:'入口已停用。不会取消任务或撤回已交付的材料。'};
}
