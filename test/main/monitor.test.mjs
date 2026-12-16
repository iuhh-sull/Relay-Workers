import {after,test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {setImmediate as flush} from 'node:timers/promises'
import {fixture} from '../qa/fixture.mjs'

const env=await fixture(`
 export {ConnectionMonitor,localMonitor} from './src/diagnostics/monitor.ts';
 export {MemoryCircuits} from './src/transport/circuit.ts';
 export {recover,openResponse} from './src/transport/retry.ts';
 export {Failure} from './src/limits.ts';
`)
after(()=>env.close())
const {ConnectionMonitor,recover,MemoryCircuits,openResponse,Failure}=env.api
const options={enabled:true,public_checks:false,days:7,interval_seconds:120,max_events:5000}
function host(t,fn){
 const root=fs.mkdtempSync(path.join(env.tmp,'observer-'))
 let at=Date.now()
 const requests=[]
 const create=()=>{
  const m=new ConnectionMonitor(root,async(name,signal)=>{
   requests.push(name)
   return fn?fn(name,signal):200
  },()=>at)
  t.after(()=>m.stop())
  return m
 }
 const clock={now:()=>at,circuits:new MemoryCircuits(),random:()=>0,sleep:async n=>{at+=n}}
 const opts={id:'private-site-name',model:'private-model',traffic:{kind:'responses',estimate:123},
  signal:new AbortController().signal,clock}
 return {root,create,requests,opts,advance:n=>{at+=n}}
}

test('默认不落盘，按请求关联 502、503、断流和自动恢复，不保存正文、模型或真实站名',async t=>{
 const {root,create,requests,opts,advance}=host(t)
 const m=create()
 m.start()
 assert.equal(m.read().config.enabled,false)
 await recover(opts,async()=>1)
 assert.deepEqual(fs.readdirSync(root),[])
 m.save(options,0)
 let sent=0
 const value=await recover(opts,async(report,observer)=>{
  const status=[502,503,200,200][sent++]
  advance(17)
  await openResponse(async()=>new Response('private-content',{status,headers:{'x-id':'private-header'}}),
   opts.signal,opts.clock,undefined,observer)
  advance(8)
  observer.first()
  if(sent===3)throw new Failure('stream',true,0,false,0,'private-reason')
  report({total_tokens:147})
  return 'private-result'
 })
 assert.equal(value,'private-result')
 const data=m.read(true)
 assert.equal(sent,4)
 assert.deepEqual(data.rows.map(x=>x.status),[200,200,503,502])
 assert.equal(data.rows[0].first_event_ms,25)
 assert.ok(data.rows[0].wait_ms>0)
 assert.equal(data.rows[1].category,'stream')
 assert.equal(new Set(data.rows.map(x=>x.request)).size,1)
 assert.equal(data.counts[0].recovered,1)
 assert.equal(data.counts[0].bad_gateway,1)
 assert.equal(data.counts[0].unavailable,1)
 assert.equal(data.counts[0].streams,1)
 assert.doesNotMatch(JSON.stringify(data),/private-|total_tokens|estimate|salt/)
 assert.deepEqual(requests,[])
})

test('跨进程复用开关，关闭或清空使旧回调失效，重新启用后恢复记录',async t=>{
 const {create,opts,advance}=host(t)
 const first=create(),other=create()
 first.start()
 other.save(options,0)
 const old=first.begin('private-site',{})
 assert.throws(()=>first.save(options,0),/另一窗口/)
 other.save({...options,enabled:false},1)
 old({kind:'title',outcome:'complete',duration_ms:10})
 await recover(opts,async()=>1)
 assert.equal(first.read().total,0)
 other.save(options,2)
 await recover(opts,async()=>1)
 const late=first.begin('private-site',{})
 first.stop()
 const restarted=create()
 restarted.start()
 assert.equal(restarted.read().total,1)
 assert.equal(restarted.config().enabled,true)
 const beforeClear=other.begin('test',{})
 restarted.clear(3)
 beforeClear({kind:'models',outcome:'complete',duration_ms:27})
 late({kind:'sdk',outcome:'complete',duration_ms:4})
 assert.equal(other.read().total,0)
 advance(10000)
 restarted.tick()
 other.tick()
 advance(10000)
 restarted.tick()
 assert.equal(restarted.read().pulse.run_ms,10000)
 advance(24000)
 restarted.tick()
 assert.equal(restarted.read().pulse.longest_ms,10000)
 assert.equal(restarted.read().pulse.run_ms,0)
 assert.equal(restarted.read().pulse.observed_ms,10000)
 assert.equal(other.read().rows[0].outcome,'gap')
 await recover(opts,async()=>2)
 assert.equal(restarted.read().counts.find(x=>x.source==='gateway').total,1)
})

test('公网对照需单独选择，多个入口共用间隔，关闭后中止未结束采样',async t=>{
 let pending=false,aborted=0
 const {create,requests,advance}=host(t,async(name,signal)=>{
  if(pending)return new Promise((_,reject)=>signal.addEventListener('abort',()=>{aborted++;reject(Error())}))
  return name==='node'?200:503
 })
 const one=create(),two=create()
 one.start()
 one.save(options,0)
 assert.deepEqual(requests,[])
 one.save({...options,public_checks:true},1)
 two.start()
 await flush()
 assert.deepEqual(requests,['node','python'])
 assert.equal(one.read().total,2)
 assert.equal(one.read().counts.find(c=>c.target==='python').unavailable,1)
 advance(119999)
 two.tick()
 assert.equal(requests.length,2)
 pending=true
 advance(1)
 one.tick()
 assert.equal(requests.length,4)
 one.save({...options,enabled:false},2)
 await flush()
 assert.equal(aborted,2)
 advance(120000)
 two.tick()
 assert.equal(requests.length,4)
 assert.equal(one.read().rows.filter(x=>x.source==='control').length,2)
 assert.equal(one.read().rows.filter(x=>x.source==='local'&&x.outcome==='gap').length,1)
})

test('监测数据有上限，保留期和标记类型有效，记录损坏不影响网关',async t=>{
 const {create,root,advance,opts}=host(t)
 const m=create()
 assert.throws(()=>m.save({...options,days:0},0))
 m.save({...options,days:1,max_events:100},0)
 assert.throws(()=>m.mark('private-note'))
 for(let i=0;i<102;i++)m.mark('stream')
 assert.equal(m.read().rows.length,40)
 assert.equal(m.read(true).rows.length,100)
 advance(86400001)
 m.mark('restored')
 assert.equal(m.read().total,1)
 m.stop()
 fs.writeFileSync(path.join(root,'connection-monitor.sqlite'),'damaged')
 const broken=create()
 broken.start()
 assert.equal(await recover(opts,async()=>17),17)
})
