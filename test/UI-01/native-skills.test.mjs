import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {fields,isolated,sha} from './extension-fixture.mjs'

test('仅将有有效授权的项目技能复制到私有 CLI 目录，助手同名优先，撤销与内容变化不能复用',async t=>{
  const {api}=await isolated(t)
  const write=(action,op,expectedVersion,extra)=>api.deskAction({action,op,expectedVersion,assistant_id:'default',operationId:randomUUID(),...extra})
  const note='---\r\nname: local-math\r\ndescription: Local arithmetic.\r\n---\r\nAdd two numbers.\r\n'
  const files=new Map([[fields.resource,Buffer.from(note)],['unselected/SKILL.md',Buffer.from(note.replace('local-math','private'))]])
  const manifest={id:fields.id,kind:'skill',version:'1.0.0',source:'project',description:'测试说明',
    sha256:sha(note),files:[fields.resource],permissions:['read']}
  await write('local_extensions','stage',0,{manifest})
  const {item}=await write('local_extensions','enable',1,{id:fields.id})
  const scope={project:'bundle',provider:'demo',purpose:'task-instructions',source:'project',
    tool:fields.id,operation:'read',resource:fields.resource,digest:item.digest}
  const job=api.jobInput.parse({task:'核对两数之和',bundle:'bundle',provider:'demo',classification:'approved-copy',
    approved_providers:['demo'],workspace:'isolated-copy',tools:['filesystem'],file_access:'read'})
  const prepare=()=>api.prepareJob(randomUUID(),job,'demo',files)
  assert.equal(api.nativeTaskSkills(prepare(),files),undefined)
  const grant=await write('local_permissions','request',0,{scope,expiresAt:Date.now()+60000})
  await write('local_permissions','approve',1,{id:grant.item.id,scope})
  const r=prepare()
  assert.deepEqual(api.nativeTaskSkills(r,files),[api.nativeSkill(note)])
  assert.throws(()=>api.nativeTaskSkills(r,new Map([[fields.resource,Buffer.from(note+'x')]])),/摘要/)
  const preferred=api.nativeSkill(note+'\r\nDouble check.')
  r.context.instructionProfile={version:1,skills:[preferred]}
  assert.deepEqual(api.nativeTaskSkills(r,files),[preferred])
  preferred.sha256='0'.repeat(64)
  assert.throws(()=>api.nativeTaskSkills(r,files),/快照/)
  delete r.context.instructionProfile
  await write('local_permissions','revoke',2,{id:grant.item.id,scope})
  assert.throws(()=>api.nativeTaskSkills(r,files),/授权/)
})

test('沙箱只写入已核验的单个 Markdown 文件，拒绝路径、摘要、重复名称和超长输入',()=>{
  execFileSync(process.platform==='win32'?'python':'python3',['-I','-B','-c',`
import hashlib, pathlib, runpy, tempfile
copy = runpy.run_path('release/runtime/sandbox/client.py')['private_skills']
def skill(name, text):
    return {'id':name,'text':text,'sha256':hashlib.sha256(text.encode()).hexdigest()}
valid = skill('local-math', 'Calculate.\\r\\n')
for payload in [None, [valid, valid], [valid, skill('../name', 'x')], [dict(valid,path='foo')],
                [dict(valid,sha256='0'*64)], [skill('large','x'*32769)],
                [skill('s'+str(i),'x'*32768) for i in range(5)]]:
    with tempfile.TemporaryDirectory() as tmp:
        try:
            copy(tmp, payload)
        except ValueError:
            assert not list(pathlib.Path(tmp).iterdir())
        else:
            raise AssertionError('unexpected skill accepted')
with tempfile.TemporaryDirectory() as tmp:
    copy(tmp, [valid])
    root = pathlib.Path(tmp)
    skill_path = root / 'skills' / 'local-math' / 'SKILL.md'
    assert skill_path.read_bytes() == valid['text'].encode()
    assert [file for file in root.rglob('*') if file.is_file()] == [skill_path]
`])
})
