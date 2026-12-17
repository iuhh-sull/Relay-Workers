import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'

const result=await build({stdin:{resolveDir:process.cwd(),contents:`
 export * from './frontend/components/copy-limits.ts'
 export {CopyIgnore} from './shared/copy-ignore.ts'
`},bundle:true,write:false,platform:'node',format:'esm'})
const {skipExcess,skippedRules,overLimit,projectNote,CopyIgnore}=await import('data:text/javascript;base64,'+
 Buffer.from(result.outputFiles[0].contents).toString('base64'))
const file=(relative,size=1,checked=true)=>({relative,file:{name:relative.split('/').at(-1),size,
 arrayBuffer:()=>assert.fail('超限筛选不应打开文件内容')},checked})
const MiB=1024*1024
test('自动筛选在三个上限以内优先保留说明与代码，下载规则使用项目相对路径并转义方括号',()=>{
 const kept=[file('AGENTS.md'),file('src/main.py'),file('renders/a.png',32*MiB)]
 const removed=[file('models/x[1].blend',300*MiB),file('renders/b.png',32*MiB)]
 const input=[...kept,...removed]
 assert.equal(overLimit(input),true)
 const skipped=skipExcess(input)
 assert.deepEqual(skipped,new Set(removed))
 assert.equal(overLimit(input.filter(item=>!skipped.has(item))),false)
 const ignore=new CopyIgnore(skippedRules(skipped))
 for(const item of removed)assert.equal(ignore.excludes(item.relative),true)
 for(const item of kept)assert.equal(ignore.excludes(item.relative),false)
 assert.equal(ignore.excludes('models/x1.blend'),false)
 assert.equal(ignore.excludes('misc/models/x[1].blend'),false)
})
test('501 个文件、未选的大文件、恰好达到容量上限以及说明清单',()=>{
 const notes=['AGENTS.md','MEMORY.md','SKILL.md','Rules.md','pytest.rules'].map(name=>file(name,1024))
 assert.ok(notes.every(r=>projectNote(r.file.name)))
 const images=Array.from({length:496},(_,n)=>file('image'+n+'.png'))
 const items=[...images,...notes]
 assert.equal(overLimit(items),true)
 assert.deepEqual([...skipExcess(items)],[images.at(-1)])
 const exact=[file('a.blend',32*MiB),file('b.glb',32*MiB),file('c.jpg',32*MiB+1,false)]
 assert.equal(overLimit(exact),false)
 assert.equal(skipExcess(exact).size,0)
})
