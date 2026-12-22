import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {fixture} from '../qa/fixture.mjs'

async function setup(t){
 const f=await fixture([
  "export {readProjectSource} from './src/permissions/project-source.ts'",
  "export {blockedCopyPath} from './shared/copy-path.ts'",
  "export {submitDesk} from './src/application/submissions.ts'",
  "export {localWorkspace} from './src/application/workspaces.ts'",
  "export {reviewRanges} from './src/privacy.ts'"
 ].join('\n'))
 t.after(()=>f.close())
 const folder=fs.mkdtempSync(path.join(path.dirname(f.tmp),'rw-fixture-'))
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
 const put=(file,text)=>fs.writeFileSync(path.join(folder,file),text)
 const load=opts=>f.api.readProjectSource(folder,{workspace_cli:true,...opts})
 return {a:f.api,folder,load,put}
}
test('ordinary source, inline values and individual review spans',async t=>{
 const {a,put,load}=await setup(t)
 const safe={'auth.ts':'export const enabled=true','settings.py':'SIZE=10','tasks.ts':'export const enabled=true','tasks.py':'SIZE=10',
  'env.ts':'const password = process.env.DB_PASSWORD;','env.py':'password = os.getenv("DB_PASSWORD")',
  'opts.ts':'function count(options: {password: string}) { const password = options.password; return password.length; }',
  'form.ts':'const password = input.value;','empty.ts':'const password = "";','form.py':"password = form.get('password')",'label.ts':'const label = "Password";'}
 for(const [name,value] of Object.entries(safe))put(name,value)
 put('literal.ts','const password = "demo-value";')
 put('literal.py','SIZE=10\npassword = "demo-value"')
 for(const name of ['auth.json','settings.json','.env','id_rsa','credentials.json','auth.key'])assert.equal(a.blockedCopyPath(name),true)
 const result=load({excludePrivate:true})
 assert.deepEqual([...result.files.keys()].sort(),Object.keys(safe).sort())
 assert.equal(result.skipped.unsafe,2)
 const source='😀 password = "demo-value"; secret = "fixture";\r\nsomeone@example.org'
 assert.deepEqual(a.reviewRanges(source,'a.ts').map(m=>source.slice(m.start,m.end)),['password = "demo-value"','secret = "fixture"','someone@example.org'])
})
test('new upload must be reviewed before publishing and cannot swap bytes or reuse stale choices',async t=>{
 const {a}=await setup(t)
 const q={provider:'demo',task:'Check',access:'read',operation_id:randomUUID(),files:['alpha.py','beta.py','ok.py'].map(file=>({file,data:''}))}
 const rows=['SIZE=3\r\npassword="demo"\r\nsecret="two"','someone@example.org','print(1)'].map(s=>Buffer.from(s))
 const {copy_review:r}=a.submitDesk(q,rows)
 assert.equal(r.items.length,2)
 assert.deepEqual(r.items[0].lines.map(x=>x.line),[2,3])
 assert.equal(a.store().db.prepare('SELECT count(*) AS n FROM tasks').get().n,0)
 const copy_choice={proof:r.proof,expires:r.expires,include:[0]}
 assert.throws(()=>a.submitDesk({...q,copy_choice},[Buffer.from('secret="changed"'),...rows.slice(1)]),/变化/)
 assert.throws(()=>a.submitDesk({...q,access:'exec',copy_choice},rows),/变化/)
 const result=a.submitDesk({...q,copy_choice},rows)
 assert.deepEqual(a.submitDesk({...q,copy_choice},rows),result)
 assert.deepEqual([...a.snapshot(a.read(result.id)).keys()],['alpha.py','ok.py'])
 assert.doesNotMatch(JSON.stringify([result,a.read(result.id).context.copyReport]),/someone@|password=|secret=/)
})
test('no repeat classification on preview and import; edits with identical length and rule changes rechecked',async t=>{
 const {a,folder,load,put}=await setup(t)
 a.store()
 for(let i=0;i<50;i++)put('item'+i+'.py','print(10)')
 const original=load({preview:true})
 assert.equal(original.stats.checked,50)
 const next=load({expectedIdentity:original.identity})
 assert.equal(next.stats.checked,0)
 assert.equal(next.stats.reused,50)
 const file=path.join(folder,'item1.py'),old=fs.statSync(file)
 put('item1.py','print(20)')
 fs.utimesSync(file,old.atime,old.mtime)
 const changed=load()
 assert.equal(changed.stats.checked,1)
 assert.equal(changed.files.get('item1.py').toString(),'print(20)')
 put('.relayprivacy','item1.py\n')
 assert.throws(()=>load({rules_sha256:original.rules_sha256}),/规则/)
 assert.equal(load().files.has('item1.py'),false)
})
