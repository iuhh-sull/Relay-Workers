import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {Server} from '@modelcontextprotocol/sdk/server/index.js';
import {resilientStdio} from '../runtime/stdio.mjs';
import {CallToolRequestSchema, ListToolsRequestSchema} from '@modelcontextprotocol/sdk/types.js';
import {AccessError, readEntry} from './access.mjs';
import {snippet} from './formats.mjs';
import {openRelayClient, publicError, version} from './runtime.mjs';
import {links} from './links.mjs';

export {openRelayClient,version};

export function configuration(policy,entry) {
  return snippet(readEntry(policy,entry), process.execPath, fileURLToPath(import.meta.url));
}

function fault(error) {
  const {code,message,details} = publicError(error);
  return {error:{code,message,...details}};
}

async function serve(client) {
  const server = new Server({name:'relay-restricted',version},{capabilities:{tools:{}}});
  let ready = false, closing;
  server.oninitialized = () => {ready=true};
  server.setRequestHandler(ListToolsRequestSchema,() => {
    if (!ready) return {tools:[]};
    try {return {tools:client.listTools()}} catch {return {tools:[]}}
  });
  server.setRequestHandler(CallToolRequestSchema,async ({params},extra) => {
    try {
      if (!ready || params.task) throw new AccessError('INITIALIZE','请完成本地 MCP 初始化后调用工具。');
      const result = await client.call(params.name,params.arguments,{signal:extra.signal});
      return {content:[{type:'text',text:JSON.stringify(result)}]};
    } catch (error) {
      return {isError:true,content:[{type:'text',text:JSON.stringify(fault(error))}]};
    }
  });
  const stop = () => {
    if (!closing) closing=Promise.resolve().then(async () => {
      await server.close().catch(() => {});
      await client.close().catch(() => {});
    });
    return closing;
  };
  server.onclose=stop;
  process.stdin.once('end',stop);
  process.once('SIGTERM',stop);
  process.once('SIGINT',stop);
  await server.connect(resilientStdio());
}

async function main(argv) {
  const [op,entry,mode,policy,tool] = argv;
  if (!op || ['--help','-h','help'].includes(op)) {
    process.stdout.write([
      'Relay Workers 受限客户端',
      'prepare <入口> --mode live --job <任务编号> [--access status|read|reply|manage|inspect] [--confirm]',
      'prepare <入口> --mode live --access dispatch --provider my-provider --model your-model-id [--confirm]',
      '副本派单在 dispatch 参数后增加 --bundle 材料包编号 --copy read|write|exec，exec 可附 --command-review。',
      'links --mode live',
      'revoke <授权编号> --mode live [--confirm]',
      'config <入口> <策略绝对路径>',
      'call <入口> live <策略绝对路径> <工具>    参数从标准输入读取',
      '入口可选 codex、codex-cli、claude-code、deepseek、opencode、agy、cursor、api。',
      'inspect 仅共享本任务的进度、用量与诊断，不含答复正文或写权限。',
      '请替换站点和模型占位符。prepare 和 revoke 先预览，核对后加 --confirm。无需手改 JSON。',''
    ].join('\n'));
    return;
  }
  if (['prepare','links','revoke'].includes(op)) {
    process.stdout.write(JSON.stringify(await links(argv,fileURLToPath(import.meta.url)),null,2)+'\n');
    return;
  }
  if (op === 'config' && argv.length === 3) {
    // The third argument is the policy path for config. The generated
    // command pins the reviewed mode so a policy change needs a new launch.
    process.stdout.write(configuration(mode,entry));
    return;
  }
  if (op === 'serve' && argv.length === 4) {
    await serve(openRelayClient({entry,mode,policy}));
    return;
  }
  if (op === 'call' && argv.length === 5) {
    const client = openRelayClient({entry,mode,policy});
    try {
      const chunks=[];
      let size=0;
      for await (const chunk of process.stdin) {
        if ((size += chunk.length)>262144) throw new AccessError('ARGUMENTS','输入太长。');
        chunks.push(chunk);
      }
      let input;
      try {input=JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/,''))}
      catch {throw new AccessError('ARGUMENTS','请从标准输入提供一个 JSON 对象。')}
      process.stdout.write(JSON.stringify(await client.call(tool,input))+'\n');
    } finally {await client.close()}
    return;
  }
  throw new AccessError('USAGE','用法为 config <入口> <策略绝对路径>，或 call <入口> live <策略绝对路径> <工具>。');
}

if (import.meta.main ?? (process.argv[1] && fs.existsSync(process.argv[1]) &&
    fs.realpathSync.native(process.argv[1]) === fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).catch(error => {
    process.stderr.write(JSON.stringify(fault(error))+'\n');
    process.exitCode=1;
  });
}
