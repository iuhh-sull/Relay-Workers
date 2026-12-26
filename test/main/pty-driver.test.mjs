import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {once} from 'node:events';
import {fixture} from '../qa/fixture.mjs';
import {ptyDriver} from '../fixtures/pty-driver.mjs';

test('PTY fixture uses the registered driver, honours the effective profile and closes the bridge via EOF',{timeout:15000},async t=>{
 const f=await fixture(`
  export {Box} from './src/box.ts';
  export {setSandboxDriverForTest,activeSandboxDriver} from './src/sandbox/registry.ts';
 `);
 const {Box,setSandboxDriverForTest,activeSandboxDriver}=f.api;
 const original=activeSandboxDriver();
 t.after(()=>{setSandboxDriverForTest(undefined);f.close()});
 const work=path.join(f.tmp,'work dir');
 fs.mkdirSync(work);
 fs.writeFileSync(path.join(f.tmp,'bridge.py'),`
import json, os, sys
for line in sys.stdin:
    req = json.loads(line)
    print(json.dumps(dict(rpc_id=req['rpc_id'], memory=os.getenv('RELAY_MEMORY_GIB'),
        loop=os.getenv('RELAY_PRIVATE_LOOPBACK'), cli=os.getenv('RELAY_WORKSPACE_CLI'),
        image=os.getenv('RELAY_IMAGE_REVISION'), cpu=os.getenv('RELAY_CPU_PERCENT'),
        disk=os.getenv('RELAY_DISK_MIB'), target=os.getenv('RELAY_IMAGE_NAME'), leak=os.getenv('RELAY_TEST_HOST_ONLY'))),flush=True)
with open('clean-stop','a') as f:
    f.write('x')
`);
 const env={TMPDIR:f.tmp,PATH:process.env.PATH,SystemRoot:process.env.SystemRoot};
 const driver=ptyDriver({work,env});
 setSandboxDriverForTest(driver);
 const box=new Box();
 try{
  assert.equal(box.driver,driver);
  const result=await box.ask({op:'ping'});
  assert.equal(result.memory,String(box.effective.memory_gib));
  assert.equal(result.cli,null);
  assert.equal(result.image,'image.fixture');
  assert.equal(result.cpu,String(box.effective.cpu_percent));
  assert.equal(result.disk,String(box.effective.disk_mib));
  assert.equal(result.target,box.effective.image);
 }finally{await box.close()}
 assert.equal(fs.readFileSync(path.join(work,'clean-stop'),'utf8'),'x');
 const handle=driver.launch({profile:{memory_gib:4,cpu_percent:500,disk_mib:256,image:'custom',revision:'image.custom',workspace_cli:true},loopback:true,env:{RELAY_TEST_HOST_ONLY:'fixture'}});
 const closed=once(handle.child,'close');
 let response='';
 handle.child.stdout.setEncoding('utf8').on('data',data=>{response+=data});
 handle.child.stdin.write('{"rpc_id":"1"}\n');
 handle.stop();
 handle.stop();
 assert.deepEqual(await closed,[0,null]);
 assert.deepEqual(JSON.parse(response),{rpc_id:'1',memory:'4',loop:'1',cli:'1',image:'image.custom',cpu:'500',disk:'256',target:'custom',leak:null});
 assert.equal(fs.readFileSync(path.join(work,'clean-stop'),'utf8'),'xx');
 setSandboxDriverForTest(undefined);
 assert.equal(activeSandboxDriver(),original);
});
