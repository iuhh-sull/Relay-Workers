// Each formatter gets the same Node executable and the same four positional
// arguments. No formatter reads or edits a client configuration file.
const json = value => JSON.stringify(value, null, 2) + '\n';
const id = 'relay-restricted';

function codex({command, args, tools}) {
  // JSON basic strings and arrays are also TOML for the validated paths.
  return [
    `[mcp_servers.${id}]`,
    'command = ' + JSON.stringify(command),
    'args = ' + JSON.stringify(args),
    'enabled_tools = ' + JSON.stringify(tools),
    'tool_timeout_sec = 130',
    ''
  ].join('\n');
}

const formats = Object.freeze({
  codex,
  'codex-cli': codex,
  cursor: ({command, args}) => json({mcpServers: {[id]: {command, args}}}),
  'claude-code': ({command, args}) => json({mcpServers: {[id]: {type: 'stdio', command, args}}}),
  agy: ({command, args, tools}) => json({mcpServers: {[id]: {command, args, enabledTools: tools, timeoutSeconds: 130}}}),
  opencode: ({command, args}) => json({mcp: {servers: {[id]: {type: 'local', command: [command, ...args]}}}}),
  // A JSON sequence is valid YAML 1.2. This is a single Cordis patch,
  // independent of the other servers already active in the profile.
  deepseek: ({command, args}) => json([{insert: [{
    id: 'mcp-' + id, name: '@deepseek-ai/dsh-mcp-client',
    config: {serverName: id, transport: 'stdio', command, args, toolCallTimeoutMs: 130000}
  }]}]),
  // SDK-neutral launch descriptor for another local process.
  api: ({command, args}) => json({command, args})
});

export const adapters = Object.freeze(Object.keys(formats));

export function snippet(entry, executable, modulePath) {
  const {policy, name, mode, adapter, tools} = entry;
  const args = [modulePath, 'serve', name, mode, policy];
  if ([executable, ...args].some(x => /[\x00-\x1f\x7f]|\$\{|\{(?:env|file):/i.test(x))) {
    throw Error('配置路径包含控制字符或客户端模板');
  }
  return formats[adapter]({command: executable, args, tools});
}
