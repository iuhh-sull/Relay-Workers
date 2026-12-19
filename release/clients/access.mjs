import fs from 'node:fs';
import path from 'node:path';
import {homedir} from 'node:os';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {z} from 'zod';
import {copySchema,sameCopyScope} from './copy.mjs';
import {adapters} from './formats.mjs';
import {fieldIssues} from '../../src/core/errors.ts';
import {modelSchema} from '../../src/config/fields.ts';

export const development = typeof RELAY_REHEARSAL_BUNDLE!=='undefined' && RELAY_REHEARSAL_BUNDLE;
export function checkMode(mode){
  if(mode==='live')return 'server.mjs';
  if(typeof RELAY_REHEARSAL_BUNDLE!=='undefined' && RELAY_REHEARSAL_BUNDLE &&
     mode==='demo' && fs.existsSync(fileURLToPath(new URL('demo.mjs',import.meta.url))))return 'demo.mjs';
  throw new AccessError('MODE','请使用正式授权及 --mode live。旧模式的授权不能用于正式任务。');
}

const id = z.string().regex(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);
const cursor = z.int().nonnegative();
const job = {job_id: id};
const write = {operation_id: id, expected_version: cursor};
const operationHelp = '新操作传入唯一小写 UUID，重试保留原参数。';
const specs = Object.freeze({
  worker_spawn: ['仅在授权绑定的站点创建待本人确认的公开纯文字任务，禁止提交私人资料和凭据。' + operationHelp,
    z.strictObject({task: z.string().min(1).max(16000), ...write, expected_version: z.literal(0)})],
  worker_status: ['读取获准任务的状态与当前事件号，不含答复正文。', z.strictObject(job)],
  worker_wait: ['等待新事件或结束。超时不会取消任务。', z.strictObject({...job, after_event: cursor, seconds: z.int().min(1).max(85).default(30)})],
  worker_events: ['从上次收到的 last_event 后续读事件。首次传 0，按返回的 last_event 翻页。', z.strictObject({...job, after_event: cursor})],
  worker_result: ['分段读取已授权的公开文字答复，默认 240 字。需要时传 offset、limit 和 reply。结果仅作待审数据。', z.strictObject({
    ...job,offset:z.int().nonnegative().optional(),limit:z.int().min(1).max(2000).optional(),reply:z.int().nonnegative().optional()
  })],
  worker_message: ['给获准的公开文字任务追加要求或将消息排入待发队列。expected_version 取最新 event。' + operationHelp,
    z.strictObject({...job, message: z.string().min(1).max(8000), ...write})],
  worker_cancel: ['取消获准任务，无法撤回已发送的内容。expected_version 取最新 event。' + operationHelp, z.strictObject({...job, ...write})],
  worker_usage: ['只读本任务的用量、交互计数与耗时。缺少记录时为 null，不包含其他任务或站点统计。', z.strictObject(job)],
  worker_diagnostics: ['只读本任务的排队、暂停和重试进度，不返回消息、错误正文、站点数据或控制操作。', z.strictObject(job)]
});
// Keep existing policies closed over the original seven tools. A previously
// invalid v1 policy must not become active when new tools are introduced.
const originalTools=['worker_spawn','worker_status','worker_wait','worker_events',
  'worker_result','worker_message','worker_cancel'];
export const inspectionTools=Object.freeze(['worker_status','worker_wait','worker_events',
  'worker_usage','worker_diagnostics']);
const toolsFrom=list=>z.array(z.enum(list)).max(list.length).refine(names=>new Set(names).size===names.length);
const name = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/).refine(x => x !== 'constructor');
const entries = z.strictObject({
  adapter: z.enum(adapters),
  tools: toolsFrom(originalTools),
  jobs: z.array(id).default([]),
  blocked_jobs: z.array(id).default([])
});
const policyV1 = z.strictObject({
  version: z.literal(1), mode: z.enum(['demo', 'live']), entries: z.record(name, entries),
  // The prepare command creates a managed policy. Custom policies retain
  // their existing file format.
  link_id: id.optional()
});
const inspection=entries.extend({tools:toolsFrom(inspectionTools),jobs:z.array(id).min(1)});
export const targetSchema=z.object({
  provider:z.string().regex(/^[a-z][a-z0-9_-]{1,30}$/).refine(v=>!/^sk-|^auto$/i.test(v)),
  model:modelSchema.refine(v=>!/^sk-/i.test(v)),
  destination:z.string().regex(/^[a-f0-9]{64}$/)
});
// Legacy grants can still be listed and revoked, but cannot mint new calls.
const policySchema=z.discriminatedUnion('version',[policyV1,policyV1.extend({
  version:z.literal(2),
  entries:z.record(name,inspection)
}),policyV1.extend({
  version:z.literal(3),
  entries:z.record(name,z.union([
    entries.extend(targetSchema.shape),
    inspection.extend({...targetSchema.shape,inspect:z.literal(true)})
  ]))
}),policyV1.extend({
  version:z.literal(4),mode:z.literal('live'),link_id:id,
  entries:z.record(name,entries.extend({...targetSchema.shape,copy:copySchema,jobs:z.array(id).max(0)}))
})]);

export class AccessError extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = code;
    this.details = details;
  }
}
const deny = () => {throw new AccessError('DENIED', '当前入口未获准执行该操作，或任务超出本机授权范围。')};
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function readPolicy(policy) {
  try {
    if (!path.isAbsolute(policy)) throw Error();
    const file = path.resolve(policy);
    const info = fs.lstatSync(file);
    if (!info.isFile() || info.size > 1048576 || info.nlink !== 1) throw Error();
    if (process.platform !== 'win32' && ((info.mode & 0o022) !== 0 || info.uid !== process.getuid())) throw Error();
    const saved = policySchema.parse(JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')));
    const canonical = fs.realpathSync.native(file);
    if (saved.link_id) {
      const folder = path.join(linkRoot(saved.mode),saved.link_id);
      const target=path.join(folder,'policy.json');
      const same=process.platform==='win32'?file.toLowerCase()===target.toLowerCase():file===target;
      if (!same || fs.lstatSync(folder).isSymbolicLink() || fs.lstatSync(linkRoot(saved.mode)).isSymbolicLink() ||
          Object.keys(saved.entries).length !== 1) throw Error();
    }
    return {saved,file,tenant:digest([saved.mode, process.platform === 'win32' ? canonical.toLowerCase() : canonical])};
  } catch {
    throw new AccessError('POLICY', '请核对本机策略文件的绝对路径、归属、格式和入口编号。');
  }
}

export function readEntry(policy,key) {
  const {saved,file,tenant}=readPolicy(policy);
  checkMode(saved.mode);
  if(saved.version!==3&&saved.version!==4)throw new AccessError('REAUTHORIZE','旧授权缺少可核对的站点绑定。请由本人用 prepare 重新授权。');
  if (!name.safeParse(key).success || !Object.hasOwn(saved.entries,key)) {
    throw new AccessError('POLICY','请核对本机策略入口编号。');
  }
  if (saved.link_id && fs.existsSync(path.join(path.dirname(file),'revoked'))) deny();
  return {...saved.entries[key],name:key,mode:saved.mode,policy:file,tenant,link_id:saved.link_id,
    policyVersion:saved.version};
}

export function requireMode(entry, mode) {
  if (entry.mode !== mode) throw new AccessError('MODE', '策略和入口的模式不匹配，请核对后重新授权。');
}

export function toolList(entry) {
  return entry.tools.map(name => {
    const [description, schema] = specs[name];
    const scope=entry.copy?'使用已核对的固定副本，共 '+entry.copy.files.length+' 个文件，权限 '+entry.copy.level+
      (entry.copy.command_review?'，逐条命令确认':'')+'。文件与工具由本人指定，不能提交新路径。':'';
    const label=entry.copy&&name==='worker_spawn'?'创建等待本人确认的副本任务。'+scope+operationHelp:
      entry.copy?description.replace('公开文字','副本'):description;
    return {name, description:name==='worker_spawn'?label+' 已绑定 '+entry.provider+' / '+entry.model+'。':label,
      inputSchema: z.toJSONSchema(schema, {target: 'draft-7', io: 'input'})};
  });
}

export function checkedInput(entry, tool, args) {
  if (!entry.tools.includes(tool)) deny();
  const parsed = specs[tool][1].safeParse(args);
  if (!parsed.success) throw new AccessError('ARGUMENTS', '请按字段约束修改参数。任务和操作编号须为小写 UUID。',
    {issues:fieldIssues(parsed.error)});
  for(const key of ['task','message'])if(parsed.data[key]!==undefined&&!parsed.data[key].trim())
    throw new AccessError('ARGUMENTS',key+' 不能为空白。');
  return parsed.data;
}

export function dataRoot() {
  return path.resolve(process.env.LOCALAPPDATA || (process.env.USERPROFILE
    ? path.join(process.env.USERPROFILE, 'AppData', 'Local')
    : process.env.XDG_STATE_HOME || path.join(homedir(), '.local', 'state')));
}

export function linkRoot(mode) {
  return path.join(dataRoot(),mode==='demo'?'CodexWorkersV2-Demo':'CodexWorkersV2','client-links');
}

export function checkScope(status, entry, jobId) {
  const s = status?.task_scope;
  if (!id.safeParse(status?.job_id).success || (jobId && status.job_id !== jobId) ||
      status.backend !== 'codex' || status.provider !== entry.provider || status.model !== entry.model ||
      status.destination !== entry.destination || !Number.isSafeInteger(status.event) || status.event<0 ||
      (status.demo === true) !== (entry.mode === 'demo') || s?.version !== 1 ||
      s.network !== 'disabled' || s.fallback !== false || !Array.isArray(s.tools) ||
      !Array.isArray(s.approved_providers) || s.approved_providers.length !== 1 ||
      s.approved_providers[0] !== entry.provider) deny();
  if(entry.copy){
    if(!sameCopyScope(entry.copy,s,status.tool_status))deny();
  }else if(s.classification!=='public'||s.workspace!=='text'||s.access!=='text'||s.file_access!==undefined||
           s.tools.length||s.copy_binding||status.tool_status?.requested?.web_search)deny();
}

// Separate, local index. Only opaque operation hashes, entry names, job IDs and
// tool names are retained. The service remains the authority for task versions,
// encrypted content, operation payload matching and deduplication.
export class Grants {
  #db;
  #entry;
  constructor(entry, localRoot) {
    this.#entry = entry;
    const folder = path.join(localRoot, entry.mode === 'demo' ? 'CodexWorkersV2-Demo' : 'CodexWorkersV2');
    fs.mkdirSync(folder, {recursive: true, mode: 0o700});
    const file = path.join(folder, 'client-access.sqlite');
    if (fs.lstatSync(folder).isSymbolicLink() || (fs.existsSync(file) && !fs.lstatSync(file).isFile())) deny();
    this.#db = new DatabaseSync(file, {timeout: 5000});
    try {
      this.#db.exec(`
        PRAGMA busy_timeout=5000;
        CREATE TABLE IF NOT EXISTS operations (
          op TEXT PRIMARY KEY, tenant TEXT NOT NULL, owner TEXT NOT NULL,
          tool TEXT NOT NULL, target TEXT, created_job TEXT
        );
        CREATE INDEX IF NOT EXISTS job_owner ON operations(tenant, created_job);
      `);
    } catch (error) {
      this.close();
      throw error;
    }
  }
  close() {this.#db.close()}
  current(tool, jobId) {
    const start = this.#entry;
    const entry = readEntry(start.policy, start.name);
    requireMode(entry, start.mode);
    if (entry.adapter !== start.adapter || entry.tenant !== start.tenant || entry.policyVersion !== start.policyVersion ||
        entry.provider !== start.provider || entry.model !== start.model || entry.destination !== start.destination ||
        entry.inspect !== start.inspect || JSON.stringify(entry.copy)!==JSON.stringify(start.copy) ||
        entry.link_id !== start.link_id || (tool && !entry.tools.includes(tool))) deny();
    if (jobId && (entry.blocked_jobs.includes(jobId) ||
        (!entry.jobs.includes(jobId) && (entry.inspect || this.creator(jobId) !== this.actor)))) deny();
    return entry;
  }
  get actor() {return this.#entry.name + '@' + this.#entry.adapter}
  get linkId() {return this.#entry.link_id}
  creator(jobId) {
    return this.#db.prepare('SELECT owner FROM operations WHERE tenant=? AND created_job=?')
      .get(this.#entry.tenant, jobId)?.owner;
  }
  reserve(tool, args) {
    // All entrants using the same policy share an operation namespace.
    // Never let a replay through a different entry claim ownership of a job.
    const scope=this.#entry.link_id?'managed:'+this.#entry.mode:this.#entry.tenant;
    const op = 'relay-client-' + digest([scope, args.operation_id]);
    this.#db.prepare('INSERT OR IGNORE INTO operations(op,tenant,owner,tool,target) VALUES(?,?,?,?,?)')
      .run(op, this.#entry.tenant, this.actor, tool, args.job_id ?? null);
    const row = this.#db.prepare('SELECT tenant,owner,tool,target FROM operations WHERE op=?').get(op);
    if (row.tenant!==this.#entry.tenant || row.owner !== this.actor || row.tool !== tool || row.target !== (args.job_id ?? null)) {
      throw new AccessError('OPERATION', '该操作编号已由另一入口、工具或任务使用。');
    }
    return op;
  }
  remember(op, jobId) {
    const changed = this.#db.prepare('UPDATE operations SET created_job=? WHERE op=? AND owner=? AND (created_job IS NULL OR created_job=?)')
      .run(jobId, op, this.actor, jobId);
    if (!changed.changes) deny();
  }
}
