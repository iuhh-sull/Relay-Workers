// Exercise the public DeepSeek Harness plugin and its own MCP SDK. Keep the
// local test registry small, without loading a model or starting a web app.
import fs from 'node:fs';
import path from 'node:path';
import {createRequire} from 'node:module';
import assert from 'node:assert/strict';
const [harness,overlay,job_id,operation_id]=process.argv.slice(2);
const installed=createRequire(path.resolve(harness,'index.js'));
const {Context}=installed('@deepseek-ai/cordis');
const {McpClientHost}=installed('@deepseek-ai/dsh-mcp-client');
const ctx=new Context();
const tools=new Map();
ctx.provide('tools',{register(definition) {
  tools.set(definition.name,definition);
  return ()=>tools.delete(definition.name);
}});
const host=new McpClientHost(ctx);
const entry=JSON.parse(fs.readFileSync(overlay,'utf8'))[0].insert[0];
const config=host.validate(entry.config,[entry.id]);
const test=await host.probe(config);
assert.equal(test.ok,true,JSON.stringify(test));
assert.equal(test.closeConfirmed,true);
assert.equal(test.serverInfo.name,'relay-restricted');
const mounted=host.mount(config);
try {
  await mounted.ready;
  const expected=test.toolNames.map(name=>'mcp__relay-restricted__'+name).sort();
  assert.deepEqual([...tools.keys()].sort(),expected);
  const status=tools.get('mcp__relay-restricted__worker_status');
  await assert.rejects(status.execute({job_id:crypto.randomUUID()},
    {signal:AbortSignal.timeout(5000)}),/DENIED/);
  const response={name:test.serverInfo.name,version:test.serverInfo.version,
    registration:[...tools.keys()],scope:'DENIED'};
  if(job_id) {
    const invoke=async(name,args)=>{
      const definition=tools.get('mcp__relay-restricted__worker_'+name);
      const result=await definition.execute(args,{signal:AbortSignal.timeout(7000)});
      return JSON.parse(result.content[0].text);
    };
    const state=await invoke('status',{job_id});
    assert.equal(state.job_id,job_id);
    assert.equal(state.requested_by,'deepseek@deepseek');
    const page=await invoke('events',{job_id,after_event:0});
    assert.equal(page.last_event,state.event);
    assert.ok(page.events.length>0);
    if(operation_id){
      const request={job_id,operation_id,expected_version:state.event,message:'离线接续 21'};
      const reply=await invoke('message',request);
      assert.equal(reply.job_id,job_id);
      assert.equal(reply.operation_id,operation_id);
      assert.deepEqual(await invoke('message',request),reply);
      const later=await invoke('events',{job_id,after_event:page.last_event});
      assert.equal(later.events[0].event,page.last_event+1);
      response.before=state.event;
      response.after=later.last_event;
      response.receipt=reply.operation_id;
    }else{
      const usage=await invoke('usage',{job_id});
      const diag=await invoke('diagnostics',{job_id});
      assert.equal(usage.job_id,job_id);
      assert.equal(diag.job_id,job_id);
      assert.equal(usage.local.logical_turns,0);
      assert.equal(usage.tokens.total,null);
      assert.equal(diag.diagnostics.queue_length,0);
      for(const value of [usage,diag]){
        for(const field of ['result','command','answer_preview','resources','rolling','channel','provider_budget'])
          assert.equal(field in value,false);
      }
      response.checked=state.event;
    }
  }
  process.stdout.write(JSON.stringify(response)+'\n');
} finally {
  await mounted.dispose();
  await ctx.fiber.dispose();
}
