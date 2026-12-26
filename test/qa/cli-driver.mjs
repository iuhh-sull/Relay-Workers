// Windows-side QA adapter. Keep the real launch/stop logic and PTY protocol.
// Never use a configured image, worker installation, or host-mounted project.
import fs from 'node:fs'
import path from 'node:path'
import {spawn} from 'node:child_process'
import {createHash} from 'node:crypto'

// SHA-256 of the isolated x86_64 Linux CLI 0.177.4 and its runtime files.
// The child sees only these files and four reviewed Python bridge scripts.
const pins={
 'bin/codex':'3a06dba71debee8e224a2456767df20081b94478eae5341af05a8ba5f132885f',
 'bin/codex-code-mode-host':'474a5207b4124f527318bf391460727269e56a9654238f412009926824e62052',
 'bin/node':'41a74efb34cbde5c7632cdac0cf8bd1a14d0b8d73dc1e82755014d9a9ce70f5c',
 'codex-package.json':'ecde7ae5cf3fc1181f1931c1df9b51326c4c1199679554cf15455c815b47d103',
 'codex-path/rg':'a60f4ad2206cb0234c077d9789231fd8a0f9895ff2e2dbbb3d2c944dc14b2613',
 'codex-resources/bwrap':'512b7d47b27de10e13e86525a03d43c1a85422021b013bb15dc6384ae51f6425'
}
function mounted(file){
 const resolved=fs.realpathSync.native(file)
 if(!/^[a-z]:[\\/]/i.test(resolved)||/[\0\r\n$%]/.test(resolved))throw Error('invalid fixture location')
 return '/mnt/'+resolved[0].toLowerCase()+resolved.slice(2).replaceAll('\\','/')
}

export function cliDriver(WslSandboxDriver,fixture){
 if(process.platform!=='win32'||!path.isAbsolute(fixture))throw Error('isolated Windows QA fixture required')
 const bin=path.join(fixture,'tools')
 const tools=mounted(bin)
 const chunk=Buffer.allocUnsafe(1024*1024)
 for(const [relative,expected] of Object.entries(pins)){
  const file=path.join(bin,relative)
  if(mounted(file)!==tools+'/'+relative||!fs.lstatSync(file).isFile())throw Error('invalid CLI fixture')
  const hash=createHash('sha256'),fd=fs.openSync(file,'r')
  try{
   for(let n;(n=fs.readSync(fd,chunk,0,chunk.length,null))>0;)hash.update(chunk.subarray(0,n))
  }finally{fs.closeSync(fd)}
  if(hash.digest('hex')!==expected)throw Error('unexpected CLI fixture version')
 }
 const launcher=mounted(path.join(import.meta.dirname,'cli-launch.sh'))
 return new WslSandboxDriver({
  wslArgs:()=>[],
  wslPath:()=>launcher,
  spawn(exe,args,options){
   return spawn(exe,[...args,tools],options)
  }
 })
}
