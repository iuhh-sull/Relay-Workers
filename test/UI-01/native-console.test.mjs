import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'

const {outputFiles}=await build({stdin:{resolveDir:process.cwd(),contents:[
  "export * from './frontend/components/console-layout.ts'",
  "export * from './frontend/components/terminal.ts'",
  "export {ScreenBuffer} from './src/terminal/index.ts'"
].join('\n')},write:false,platform:'node',bundle:true,format:'esm'})
const {consoleLayout,ScreenBuffer,consume,ConsoleView}=await import('data:text/javascript;base64,'+Buffer.from(outputFiles[0].contents).toString('base64'))

test('正式交互任务默认显示终端，选择按任务和浏览器标签页保留，草稿与非 CLI 保留对话',t=>{
  const memory=new Map()
  const descriptor=Object.getOwnPropertyDescriptor(globalThis,'sessionStorage')
  Object.defineProperty(globalThis,'sessionStorage',{configurable:true,value:{
    getItem:key=>memory.get(key)??null,setItem:(key,value)=>memory.set(key,value)
  }})
  t.after(()=>{
    if(descriptor)Object.defineProperty(globalThis,'sessionStorage',descriptor)
    else delete globalThis.sessionStorage
  })
  const d={job_id:'1',status:'running',live:true,backend:'codex'}
  const layout=consoleLayout()
  for(const change of [{demo:true},{legacy:true},{backend:'sdk'},{backend:undefined},{live:false},
    ...['awaiting_confirmation','sleeping','hibernating','queued','failed','completed','cancelled','closed'].map(status=>({status}))]){
    assert.equal(layout.initial({...d,...change},true),'chat')
  }
  assert.equal(layout.initial(d,false),'chat')
  layout.choose({...d,status:'awaiting_confirmation'},'chat')
  assert.equal(layout.initial(d,true),'terminal')
  layout.choose(d,'chat')
  layout.choose(d,'changes')
  assert.equal(layout.initial({...d,status:'answered'},true),'chat')
  assert.equal(consoleLayout().initial(d,true),'chat')
  assert.equal(layout.initial({...d,job_id:'2'},true),'terminal')
  layout.choose(d,'terminal')
  assert.equal(consoleLayout().initial(d,true),'terminal')
  Object.defineProperty(globalThis,'sessionStorage',{configurable:true,get(){throw Error('disabled')}})
  const privateMode=consoleLayout()
  assert.equal(privateMode.initial(d,true),'terminal')
  privateMode.choose(d,'chat')
  assert.equal(privateMode.initial(d,true),'chat')
})

test('终端帧记录当时行列，摘要只含尺寸，重连保留原始顺序并兼容旧帧',async()=>{
  const frames=new ScreenBuffer(65536,6)
  const grid={rows:34,cols:102,lease:{secret:'do not copy'}}
  frames.write(Buffer.from('1'),grid)
  grid.rows=26
  frames.write(Buffer.from('2'),grid)
  frames.write(Buffer.from('3'))
  const {items}=frames.since()
  assert.deepEqual(items,[{n:1,data:'MQ==',rows:34,cols:102},{n:2,data:'Mg==',rows:26,cols:102},{n:3,data:'Mw=='}])
  const writes=[]
  const after=await consume(1,items,async(bytes,frame)=>writes.push([Buffer.from(bytes).toString(),frame.rows]),assert.fail)
  assert.equal(after,3)
  assert.deepEqual(writes,[['2',26],['3',undefined]])
})

test('只读终端按 PTY 尺寸重放，忽略非法尺寸，保持纯黑底并允许查询背景色',async t=>{
  const writes=[],frames=new ScreenBuffer()
  let term
  class Terminal{
    osc={}
    parser={registerCsiHandler(){},registerOscHandler:(id,handler)=>{this.osc[id]=handler}}
    constructor(options){this.options=options;term=this}
    open(){} loadAddon(){} onData(){} dispose(){}
    write(bytes,done){writes.push([this.cols,this.rows]);done()}
    resize(cols,rows){this.cols=cols;this.rows=rows}
  }
  frames.write(Buffer.from('a'),{cols:102,rows:34})
  frames.write(Buffer.from('b'),{cols:58,rows:28})
  frames.write(Buffer.from('c'),{cols:10000,rows:10000})
  frames.write(Buffer.from('d'))
  globalThis.window={Terminal,FitAddon:{FitAddon:class{fit(){} proposeDimensions(){return {rows:27,cols:66}}}},setTimeout(){},clearTimeout(){}}
  globalThis.ResizeObserver=class {observe(){}}
  t.after(()=>{delete globalThis.window;delete globalThis.ResizeObserver})
  t.mock.method(globalThis,'fetch',async path=>{
    assert.equal(path,'./screen')
    return Response.json({live:true,...frames.since()})
  })
  const view=new ConsoleView({replaceChildren(){},clientWidth:200,clientHeight:100},{},()=>{},assert.fail)
  view.open('task',14)
  await new Promise(resolve=>setImmediate(resolve))
  assert.deepEqual(writes,[[102,34],[58,28],[58,28],[58,28]])
  assert.equal(term.options.theme.background,'#000000')
  assert.equal(term.osc[11]('?'),false)
  assert.equal(term.osc[11]('#ffffff'),true)
  assert.equal(term.osc[10]('?;?'),false)
  assert.equal(term.osc[10]('#eeeeee;#ffffff'),true)
  assert.equal(term.options.disableStdin,true)
  view.stop()
})
