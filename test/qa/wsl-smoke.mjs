// Windows-only offline smoke. Use the actual Box RPC, WSL driver, bridge and
// command runner with an ephemeral bwrap filesystem, not the installed image.
import test from 'node:test'
import assert from 'node:assert/strict'
import {spawn,spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {readFileSync} from 'node:fs'
import path from 'node:path'
import {fixture} from './fixture.mjs'

const distro='Ubuntu-26.04'
const wslArgs=()=>['-d',distro,'--cd','/tmp']
const winEnv={SystemRoot:process.env.SystemRoot,WINDIR:process.env.SystemRoot}
const clean=['/usr/bin/env','-i','PATH=/usr/bin:/bin','LANG=C.UTF-8']
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
function guest(args,input){
 return spawnSync(path.join(winEnv.SystemRoot,'System32','wsl.exe'),
  [...wslArgs(),'--exec',...clean,...args],{env:winEnv,windowsHide:true,timeout:20000,encoding:'utf8',input})
}

// No project mount or host home. Only the two checked-in scripts and a
// synthetic package list are exposed to the test root as read-only files.
const launcher=`set -eu
[ "$3" = run ] || exit 0
base=$(dirname "$0")
exec /usr/bin/bwrap --die-with-parent --new-session --unshare-all \\
 --ro-bind /usr/bin /usr/bin --ro-bind /usr/lib /usr/lib --ro-bind /usr/lib64 /usr/lib64 \\
 --symlink usr/lib /lib --symlink usr/lib64 /lib64 --symlink usr/bin /bin \\
 --proc /proc --dev /dev --tmpfs /tmp --tmpfs /work --chdir /work \\
 --ro-bind "$base/bridge.py" /tmp/bridge.py --ro-bind "$base/command.py" /tmp/command.py \\
 --ro-bind "$base/packages" /etc/relay-packages /usr/bin/python3 -I -B /tmp/bridge.py
`
const stage=`import json,pathlib,shutil,sys,tempfile
files=json.load(sys.stdin)
root=pathlib.Path(tempfile.mkdtemp(prefix="relay-wsl-",dir="/tmp"))
try:
 for name in ("launch.sh","bridge.py","command.py","packages"):
  (root/name).write_bytes(files[name].encode())
 print(root)
except BaseException:
 shutil.rmtree(root)
 raise`

test('WSL temporary mount, native POSIX bridge, command and incremental receipts',
 {timeout:90000,skip:process.platform!=='win32'&&'requires Windows wsl.exe'},async t=>{
 const probe=guest(['/bin/sh','-c','test -x /usr/bin/python3 || exit 81; test -x /usr/bin/bwrap || exit 82'])
 if(probe.error?.code==='ENOENT')return t.skip('wsl.exe unavailable')
 if(probe.status===81)return t.skip('Ubuntu-26.04 requires /usr/bin/python3')
 if(probe.status===82)return t.skip('Ubuntu-26.04 requires /usr/bin/bwrap')
 assert.equal(probe.status,0,'WSL could not start the Ubuntu-26.04 probe')
 const files={'launch.sh':launcher,packages:''}
 for(const name of ['bridge.py','command.py'])files[name]=readFileSync('release/runtime/sandbox/'+name,'utf8')
 const prepared=guest(['/usr/bin/python3','-I','-B','-c',stage],JSON.stringify(files))
 assert.equal(prepared.status,0,'temporary WSL fixture staging')
 const root=prepared.stdout.trim()
 assert.match(root,/^\/tmp\/relay-wsl-[a-z0-9_]{8}$/)
 t.after(()=>{
  const cleanup=guest(['/usr/bin/python3','-I','-B','-c','import shutil,sys; shutil.rmtree(sys.argv[1])',root])
  assert.equal(cleanup.status,0,'temporary WSL fixture cleanup')
 })
 const f=await fixture(`
  export {Box} from './src/box.ts'
  export {WslSandboxDriver} from './src/sandbox/wsl-driver.ts'
 `)
 t.after(f.close)
 const {Box,WslSandboxDriver}=f.api
 function isolated(exe,args,opts){
  assert.deepEqual(args.slice(0,6),[...wslArgs(),'--exec','/bin/bash'])
  return spawn(exe,[...args.slice(0,5),...clean,...args.slice(5)],{...opts,env:winEnv})
 }
 const driver=new WslSandboxDriver({wslArgs,wslPath:()=>root+'/launch.sh',spawn:isolated,spawnDetached:isolated})
 const box=new Box(30,AbortSignal.timeout(45000),0,undefined,driver)
 try{
  const info=await box.info(false,true)
  assert.equal(info.control_check,true)
  assert.equal(info.packages_enabled,false)
  assert.equal(info.loopback_only,true)
  assert.equal(info.clean,true)
  t.diagnostic('Landlock ABI '+(info.landlock_abi??'unavailable'))
  const name='src/原件.txt',before=Buffer.from('version 1'),after=Buffer.from('version 2')
  const stream={length:before.length,sha256:sha(before),text:true,*chunks(){yield before}}
  const base=new Map([[name,stream]])
  await box.stage(base)
  assert.equal((await box.collect('checkpoint')).get(name),stream)
  const checkpoint_id=box.syncCheckpoint
  const delta={op:'sync_delta',name,checkpoint_id,size:after.length,previous_sha256:sha(before),
   sha256:sha(after),prefix_bytes:8,suffix_bytes:0,data:Buffer.from('2').toString('base64')}
  assert.deepEqual(await box.ask(delta),{ok:true,refreshed:true,next:after.length})
  assert.deepEqual(await box.ask(delta),{ok:true,identical:true,next:after.length})
  assert.equal((await box.ask({op:'digest',name,size:after.length})).sha256,sha(after))
  const update={op:'sync_put',name:'nested/new.txt',checkpoint_id,sha256:sha(before),data:before.toString('base64')}
  assert.deepEqual(await box.ask(update),{ok:true,added:true,next:before.length})
  assert.deepEqual(await box.ask({...update,name}),{ok:false,conflict:true,next:before.length})
  assert.deepEqual((await box.ask({op:'list',path:'nested'})).files,[['nested/new.txt',before.length]])
  const current=await box.collect()
  assert.equal(current.excluded,undefined)
  assert.deepEqual(current.get(name),after)
  assert.deepEqual(current.get(update.name),before)
  await t.test('run within the nested directory under command isolation',async sub=>{
   const reply=await box.ask({op:'exec',cwd:'nested',seconds:5,
    command:'set -e; printf updated > new.txt; ln -s new.txt alias.txt; printf fixture > one.txt; ln one.txt two.txt; pwd'})
   if(!info.command_isolation){
    assert.equal(reply.code,126)
    assert.equal(reply.isolated,false)
    const reason=/^(landlock_unavailable|seccomp_unavailable):/.exec(reply.stdout)?.[1]
    assert.ok(reason,'unexpected command setup failure')
    return sub.skip(reason)
   }
   assert.equal(reply.isolated,true)
   assert.equal(reply.timeout,false)
   assert.equal(reply.code,0)
   assert.equal(reply.stdout.trim(),'/work/nested')
   assert.equal((await box.ask({...update,previous_sha256:sha(before)})).conflict,true)
   const collected=await box.collect()
   assert.equal(collected.get(update.name).toString(),'updated')
   assert.deepEqual([...collected.keys()].sort(),[name,update.name].sort())
   assert.equal(collected.excluded?.restricted,3)
  })
  await t.test('partial blocks stay invisible until the final digest is verified',async()=>{
   const bytes=Buffer.alloc(2*1024*1024,7),tail=Buffer.of(42)
   const block={op:'sync_block',name:'nested/block.bin',checkpoint_id,size:bytes.length+1}
   const sha256=createHash('sha256').update(bytes).update(tail).digest('hex')
   assert.deepEqual(await box.ask({...block,offset:0,data:bytes.toString('base64')}),{next:bytes.length})
   assert.equal((await box.ask({op:'get',name:block.name})).unavailable,true)
   const final={...block,offset:bytes.length,data:tail.toString('base64'),sha256}
   assert.deepEqual(await box.ask(final),{ok:true,added:true,next:block.size})
   assert.deepEqual(await box.ask({op:'digest',name:block.name,size:block.size}),{sha256})
  })
 }finally{
  await box.close()
 }
})
