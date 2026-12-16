import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {setImmediate as tick} from 'node:timers/promises'

const {outputFiles}=await build({entryPoints:['frontend/components/terminal.ts'],write:false,platform:'browser',bundle:true,format:'esm'})
const {ConsoleView}=await import('data:text/javascript;base64,'+Buffer.from(outputFiles[0].contents).toString('base64'))

test('光标查询和焦点上报不作按键，Shift+F3、普通文字、方向键与粘贴逐字保留',async t=>{
  const sent=[],reports=new Map()
  let terminal
  class Terminal{
    constructor(options){this.options=options;terminal=this;this.modes={sendFocusMode:true}}
    parser={registerCsiHandler({prefix='',final},callback){reports.set(prefix+final,callback)}}
    loadAddon(){}
    open(){}
    dispose(){}
    focus(){this.send('\x1b[I')}
    onData(fn){this.send=fn}
  }
  globalThis.window={Terminal,FitAddon:{FitAddon:class{fit(){}}},setTimeout(){},clearTimeout(){}}
  globalThis.ResizeObserver=class {observe(){}}
  t.after(()=>{delete globalThis.window;delete globalThis.ResizeObserver})
  t.mock.method(globalThis,'fetch',async(path,opt)=>{
    const request=JSON.parse(opt.body)
    if(path==='./control')return Response.json({generation:1,expiresAt:Date.now()+10000})
    if(path==='./screen')return Response.json({live:true,n:0,items:[]})
    assert.equal(path,'./keys')
    sent.push(request.input)
    return Response.json({ok:true})
  })
  const view=new ConsoleView({replaceChildren(){}},{},()=>{},assert.fail)
  view.open('task',14)
  await view.acquire()
  terminal.send('\x1b[O')
  await tick()
  assert.deepEqual(sent,[])
  for(const name of ['n','?n']){
    assert.equal(reports.get(name)?.([6]),true)
    assert.equal(reports.get(name)?.([5]),false)
    assert.equal(reports.get(name)?.([6,1]),false)
  }
  const genuine=['\x1b[1;2R','\x1b[?1;2R','I','O','[I','[O','输入法','\x1b[A','\x1b[200~\x1b[I\x1b[O\x1b[201~','abc\x1b[O','\x1b','[','I','\r']
  for(const text of genuine)terminal.send(text)
  await tick()
  assert.equal(sent.join(''),genuine.join(''))
  terminal.modes.sendFocusMode=false
  terminal.send('\x1b[I')
  terminal.send('\x1b[O')
  await tick()
  assert.equal(sent.join(''),genuine.join('')+'\x1b[I\x1b[O')
  await view.giveBack()
  view.stop()
})
