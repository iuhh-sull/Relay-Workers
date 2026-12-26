import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {copyFields} from './copy.mjs';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {AccessError, Grants, checkedInput, checkMode, checkScope, dataRoot, readEntry, requireMode, toolList, targetSchema} from './access.mjs';

export const version = '2.6.0';

export function publicError(error) {
  if (error instanceof AccessError) return error;
  return new AccessError('UNAVAILABLE', '本地服务不可用或回执不完整。请在工作台核对原操作，勿换编号重复执行。');
}

const retry_hint='核对原回执后用最新 event 提交新的操作。不要更换编号重放未知结果。';
function progress(event,status){
  return {retry_hint,...(Number.isSafeInteger(event)&&event>=0?{current_event:event}:{}),
    ...(/^(awaiting_confirmation|queued|running|paused|answered|interrupted|sleeping|completed|cancelled|closed|failed)$/.test(status)?{status}:{})};
}
function checkCursor(after,state) {
  if(after>state.event)throw new AccessError('CURSOR','事件游标超过当前任务进度。',progress(state.event,state.status));
}
function serviceError(text) {
  let data;
  try {data=JSON.parse(text)} catch {}
  if (data?.code==='VERSION'||/版本冲突|版本已变化/.test(text)) return new AccessError('VERSION', '任务版本已变化，请核对最新进度。',progress(data?.current_event,data?.status));
  if (/已选文件有变化|忽略规则|材料包|已选材料|选定文件|文件清单/.test(text)) return new AccessError('COPY','副本内容或忽略规则有变化，请本人重新核对材料包并授权。');
  if (/站点绑定|指定模型不在|本站已暂停/.test(text)) return new AccessError('TARGET','请核对站点的绑定、启用状态和可用模型。若站点地址已变更，请本人重新授权。');
  if (/相同操作编号|操作编号.*不一致/.test(text)) return new AccessError('OPERATION', '相同操作编号不能用于不同参数。');
  if (/操作已登记|尚未确认/.test(text)) return new AccessError('PENDING', '操作已登记，请从原入口核对结果，勿换编号重发。');
  return new AccessError('REJECTED', '本地服务未接受本次请求，请核对材料、任务状态和权限。');
}

function upstreamEntry(mode) {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), checkMode(mode));
}

// Never forward incoming MCP metadata, user-provided connection settings,
// shell arguments or provider credentials. The SDK also inherits its standard
// system environment allowlist for STDIO on each platform.
async function connect(entry,localRoot,onclose) {
  const executable = upstreamEntry(entry.mode);
  const env = {LOCALAPPDATA: localRoot,RELAY_MCP_PROFILE:'full'};
  for (const key of ['USERPROFILE','TMPDIR','TEMP','TMP','SystemRoot','WINDIR','ProgramFiles','APPDATA','RELAY_WSL_DISTRO']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const transport = new StdioClientTransport({
    command: process.execPath, args: [executable], cwd: path.dirname(executable),
    env, stderr: 'ignore', maxBufferSize: 16777216
  });
  const client = new Client({name: 'relay-restricted-' + entry.name, version});
  client.onclose=onclose;
  try {
    await client.connect(transport,{timeout:10000});
    const remote = client.getServerVersion();
    if (remote?.name !== 'relay-workers' || remote.version !== version) {
      throw new AccessError('INCOMPATIBLE', '客户端与本地 Relay 服务版本不匹配，请核对同一套安装包。');
    }
    return client;
  } catch (error) {
    await client.close().catch(() => {});
    throw error;
  }
}

function pick(record, keys) {
  return Object.fromEntries(keys.filter(key => Object.hasOwn(record, key)).map(key => [key, record[key]]));
}

// The upstream metrics include provider-wide traffic, balances, resources,
// failures, other jobs' concurrency, and information about local control.
// Only a fixed list of numeric task counters crosses the inspection boundary.
function counts(record,keys) {
  return Object.fromEntries(keys.map(key=>{
    const n=record?.[key];
    return [key,Number.isSafeInteger(n)&&n>=0?n:null];
  }));
}
function present(grants, entry, tool, result, request, state) {
  const status = pick(state, ['job_id','event','status','reply','ready','provider','backend','model','effort','role',
    'created','updated','message_id','queued','delivered','draft','timed_out']);
  const answer = {...status, mode:entry.mode, requested_by:grants.actor,
    created_by:grants.creator(state.job_id) ?? 'untracked',
    task_scope:pick(state.task_scope, ['version','classification','workspace','tools','network',
      'fallback','approved_providers','access','file_access','command_review','timeout','max_turns','token_budget'])};
  if (grants.linkId) answer.link_id=grants.linkId;
  if (request.operation_id) answer.operation_id = request.operation_id;
  if (tool === 'worker_events') {
    answer.last_event = result.last_event;
    answer.has_more = result.has_more === true;
    answer.events = result.events.map(item => {
      if (item.job_id !== state.job_id) throw Error();
      return pick(item, ['job_id','event','at','kind','phase','message_id','delivery_id']);
    });
  }
  if (tool === 'worker_result') {
    answer.result = result.result && typeof result.result.answer === 'string'
      ? pick(result.result, ['answer','partial','export_pending','verified_exit_zero']) : null;
    if (answer.result && result.answer_page)
      answer.answer_page = pick(result.answer_page, ['reply','offset','length','has_more','next_offset']);
  }
  if(tool==='worker_usage'){
    answer.local=counts(result.local,['user_messages','assistant_messages','logical_turns',
      'interactions','attempts','attempts_last_60s','retries','compactions','handoffs',
      'queue_wait_ms','first_response_ms','first_event_ms','full_response_ms',
      'retry_and_window_wait_ms']);
    answer.tokens=counts(result.tokens,['input','output','cached','total','budget','remaining_budget']);
  }
  if(tool==='worker_diagnostics'){
    answer.diagnostics={
      ...counts(result,['queue_length','queue_wait_ms']),
      paused:typeof result.paused==='boolean'?result.paused:null,
      awaiting_input:typeof state.awaiting_input==='boolean'?state.awaiting_input:null,
      retry:result.retry?counts(result.retry,['attempt','nextAt']):null
    };
  }
  return answer;
}

function argumentsFor(entry,tool, request, operation) {
  if (tool === 'worker_spawn') {
    return {task: request.task, role:'general',
      provider:entry.provider, approved_providers:[entry.provider], model:entry.model,expected_destination:entry.destination,
      ...(entry.copy?copyFields(entry.copy):{classification:'public',workspace:'text',tools:[]}),
      network:'disabled', fallback:false, open_window:false,
      operation_id:operation, expected_version:0};
  }
  return operation ? {...request, operation_id:operation} : request;
}

// Local owner-only CLI preflight. A proposed shared task must already exist
// and be in the allowed scope before the fragment is made available.
export async function verifyTarget(entry,job_id,provider,model) {
  const client=await connect(entry,dataRoot());
  try {
    const request=job_id?{name:'worker_status',arguments:{job_id}}:{name:'worker_list',arguments:{}};
    const reply=await client.callTool(request,undefined,{timeout:15000});
    const raw=reply.content?.[0];
    if (reply.isError || raw?.type!=='text') throw new AccessError(job_id?'JOB':'TARGET',job_id?'请核对任务编号和模式。':'无法读取本站点设置，请在工作台核对。');
    const current=JSON.parse(raw.text);
    if(job_id){
      const target=targetSchema.safeParse(current);
      if(!target.success)throw new AccessError('TARGET','无法核对原任务的站点和模型绑定，请在工作台核对。');
      checkScope(current,{...entry,...target.data},job_id);
      return {status:current.status,...target.data};
    }
    const sites=current.providers?.filter(p=>p.mode==='interactive'&&!p.paused);
    if(!sites?.length)throw new AccessError('TARGET','尚无启用的交互站点，请先在工作台的「站点与限额」登记或启用。');
    const site=sites.find(p=>p.id===provider);
    if(!site)throw new AccessError('TARGET','指定站点不是已启用的交互站点。请核对 --provider 和工作台设置。');
    if(!(site.allowed_models??[site.default_model]).includes(model))
      throw new AccessError('TARGET','请将 --model 设为该站点配置的默认模型或允许列表内的模型。');
    const target=targetSchema.safeParse({provider,model,destination:site.destination});
    if(!target.success)throw new AccessError('TARGET','站点绑定不可核对，请检查本机服务版本和工作台配置。');
    return {...target.data,...(site.endpoint_scope==='loopback'||site.upstream_gateway===true?{
      endpoint_scope:site.endpoint_scope==='loopback'?'loopback':'public',upstream_gateway:site.upstream_gateway===true,
      strict_destination:site.strict_destination===true}: {})};
  } finally {await client.close()}
}

// Both the MCP entry and the local Node API pass through the same checks.
// Connection is deferred so a client's discovery probe cannot spawn any work.
export function openRelayClient({policy,entry:name,mode}) {
  const initial = readEntry(policy, name);
  requireMode(initial, mode);
  const localRoot = dataRoot();
  let grants, connection, closed = false;
  function access() {
    if (closed) throw new AccessError('CLOSED', '本机入口已关闭。');
    return grants ??= new Grants(initial,localRoot);
  }
  // A dropped child must not poison later calls. Only the next explicit
  // request reconnects. In-flight writes are never replayed automatically.
  function upstream() {
    if (!connection) {
      const reset=()=>{if (connection===attempt) connection=undefined};
      const attempt=connect(initial,localRoot,reset);
      attempt.catch(reset);
      connection=attempt;
    }
    return connection;
  }
  async function send(tool, args, signal, permission=tool) {
    const client = await upstream();
    signal?.throwIfAborted();
    access().current(permission,args.job_id);
    // The longest wait is 85 seconds. Together with startup and its cursor
    // preflight, the entire call fits the generated 130-second client limit.
    const timeout=tool==='worker_wait'?(args.seconds+20)*1000:permission==='worker_wait'?10000:60000;
    const reply = await client.callTool({name:tool,arguments:args}, undefined, {signal,timeout});
    const raw = reply.content?.[0];
    if (raw?.type !== 'text') throw Error();
    if (reply.isError) {
      const entry=access().current(permission,args.job_id);
      // A rejected page has no scope or cursor. Recheck both before exposing
      // progress, without adding a status call to successful reads.
      if(tool==='worker_events' && args.after_event>0){
        const status=await send('worker_status',{job_id:args.job_id},signal,permission);
        checkScope(status,entry,args.job_id);
        access().current(permission,args.job_id);
        checkCursor(args.after_event,status);
      }
      throw serviceError(raw.text);
    }
    return JSON.parse(raw.text);
  }
  async function call(tool, args, {signal}={}) {
    try {
      signal?.throwIfAborted();
      const state = access();
      const entry = state.current(tool);
      let input;
      try{input=checkedInput(entry,tool,args)}
      catch(error){
        if(error instanceof AccessError&&['worker_message','worker_cancel'].includes(tool)&&
           error.details?.issues?.some(i=>i.path==='expected_version')&&
           !error.details.issues.some(i=>i.path==='job_id')&&typeof args?.job_id==='string'){
          state.current(tool,args.job_id);
          const status=await send('worker_status',{job_id:args.job_id},signal,tool);
          checkScope(status,entry,args.job_id);
          state.current(tool,args.job_id);
          Object.assign(error.details,progress(status.event,status.status));
        }
        throw error;
      }
      const target = input.job_id;
      let current;
      if(target)state.current(tool,target);
      if (target && (input.operation_id || tool==='worker_wait')) {
        current = await send('worker_status',{job_id:target},signal,tool);
        checkScope(current,entry,target);
        const fresh = state.current(tool,target);
        if (input.expected_version > current.event) throw new AccessError('VERSION','请核对当前任务的最新版本。',progress(current.event,current.status));
        if (tool==='worker_message' && current.status==='completed' && fresh.copy)
          throw new AccessError('COPY','本次副本任务已结束。使用 worker_spawn 从固定副本重新派单，或请本人核对变更后接续。');
        if (tool === 'worker_message' && current.status === 'completed' &&
            (!fresh.tools.includes('worker_spawn') || !fresh.tools.includes('worker_result'))) {
          throw new AccessError('DENIED','已结束任务的续作需要新建和读取答复权限。');
        }
        checkCursor(input.after_event,current);
      }
      const operation = input.operation_id ? state.reserve(tool,input) : undefined;
      const result = await send(tool,argumentsFor(entry,tool,input,operation),signal);
      let status = tool === 'worker_events' ? result.current : result;
      if(tool==='worker_usage'||tool==='worker_diagnostics'){
        // Binding, counters and cursor must all come from the same snapshot.
        status={...result,event:result.version};
      }
      checkScope(status,entry,tool === 'worker_message' ? undefined : target);
      checkCursor(input.after_event,status);
      if (tool === 'worker_spawn' || (tool === 'worker_message' && status.job_id !== target)) {
        if (tool === 'worker_message' && current.status !== 'completed') throw Error();
        state.remember(operation,status.job_id);
      }
      // A user may revoke the grant while a wait request is in flight.
      state.current(tool,target);
      const fresh = state.current(tool,status.job_id);
      return present(state,fresh,tool,result,input,status);
    } catch (error) {
      if (signal?.aborted) throw new AccessError('ABORTED','已停止等待，已提交的操作请先核对回执。');
      throw publicError(error);
    }
  }
  return Object.freeze({
    listTools() {return toolList(access().current())},
    call,
    async close() {
      if (closed) return;
      closed=true;
      try {
        if (connection) await connection.then(client => client.close(), () => {});
      } finally {grants?.close()}
    }
  });
}
