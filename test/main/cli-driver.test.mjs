import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {mkdirSync,rmSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {build} from 'esbuild'
import {testTemp} from '../temp.mjs'
import {cliDriver} from '../qa/cli-driver.mjs'

function temporary(t){
 const dir=testTemp('cli-driver-')
 t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:5}))
 return dir
}

test('isolated CLI driver rejects unpinned tools before constructing the driver',t=>{
 assert.throws(()=>cliDriver(null,'relative'),/isolated Windows QA fixture required/)
 if(process.platform!=='win32')return
 const fixture=temporary(t)
 mkdirSync(join(fixture,'tools/bin'),{recursive:true})
 writeFileSync(join(fixture,'tools/bin/codex'),'wrong version')
 assert.throws(()=>cliDriver(null,fixture),/unexpected CLI fixture version/)
})

const fixture=process.env.RELAY_QA_CLI_FIXTURE
test('official CLI 0.177.4 runs with a PTY in the disconnected temporary WSL image',{
 skip:process.platform!=='win32'||!fixture,timeout:60000
},async t=>{
 const out=join(temporary(t),'driver.mjs')
 await build({entryPoints:['src/sandbox/wsl-driver.ts'],bundle:true,platform:'node',format:'esm',packages:'external',outfile:out})
 const {WslSandboxDriver}=await import(pathToFileURL(out))
 const driver=cliDriver(WslSandboxDriver,fixture)
 const {SystemRoot}=process.env
 const env={SystemRoot,WINDIR:SystemRoot,PATH:join(SystemRoot,'System32')}
 const profile={image:'default',memory_gib:4,cpu_percent:200,disk_mib:0,gpu_access:false,vram_mib:0,workspace_cli:true,packages:false}
 const box=driver.launch({id:randomUUID(),seconds:40,diskBytes:0,loopback:false,profile,scriptPath:'unused',env})
 const {child}=box
 t.after(()=>{if(child.exitCode===null&&child.signalCode===null)box.stop()})
 let output=''
 child.stdout.setEncoding('utf8').on('data',s=>{output+=s})
 child.stderr.resume()
 const done=once(child,'close')
 const command='test ! -e /mnt/c && test ! -e /mnt/d && test ! -e /work/.git && codex --version'
 child.stdin.end([JSON.stringify({op:'info',check_pty:true,rpc_id:1}),JSON.stringify({op:'exec',command,seconds:10,rpc_id:2}),''].join('\n'))
 const [code]=await done
 assert.equal(code,0)
 const rows=output.trim().split(/\r?\n/).map(line=>JSON.parse(line))
 assert.deepEqual(rows.map(r=>r.rpc_id),[1,2])
 const [info,exec]=rows
 for(const key of ['clean','loopback_only','command_isolation','control_check','workspace_cli'])assert.equal(info[key],true,key)
 for(const key of ['loopback_requested','packages_enabled'])assert.equal(info[key],false,key)
 assert.equal(info.image_revision,'image.qa01774')
 assert.equal(info.disk_mode,'tmpfs')
 assert.equal(info.memory_gib,profile.memory_gib)
 assert.equal(info.cpu_percent,profile.cpu_percent)
 assert.equal(exec.code,0)
 assert.match(exec.stdout,/\bcodex-cli 0\.177\.4\b/)
})
