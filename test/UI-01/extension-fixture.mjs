import {build} from 'esbuild'
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs'
import path from 'node:path'
import {pathToFileURL} from 'node:url'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'

export const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
export const bytes=Buffer.from('# 只允许本机读取的示例正文\r\n本段不应出现在登记请求中 5729\n')
export const fields={id:'review-notes',kind:'skill',version:'1.0.0',resource:'docs/SKILL.md',description:'测试说明'}
export async function isolated(t){
  const temp=mkdtempSync(path.join(import.meta.dirname,'extension-fixture-'))
  const env={PATH:process.env.PATH,HOME:temp,USERPROFILE:temp,TMPDIR:temp,LOCALAPPDATA:temp,APPDATA:temp}
  Object.assign(process.env,env)
  const root=path.resolve(import.meta.dirname,'../..')
  const result=await build({stdin:{resolveDir:root,contents:`
    export {deskAction,listJobs,describe} from './src/application/workbench.js'
    export {submitDesk} from './src/application/submissions.js'
    export {loadInstructions,checkInstructionReceipts} from './src/extensions/runtime.js'
    export {nativeTaskSkills} from './src/extensions/native-skills.js'
    export {nativeSkill} from './src/extensions/instruction-profile.js'
    export {closeStorage} from './src/storage/database.js'
    export {state} from './src/policy.js'
    export {prepareJob} from './src/state.js'
    export {jobInput} from './src/policy.js'
  `},bundle:true,write:false,format:'esm',target:'node24',packages:'external',platform:'node'})
  const file=path.join(temp,'api.mjs')
  writeFileSync(file,result.outputFiles[0].contents)
  const site=id=>({backend:'codex',baseURL:'https://'+id+'.example.invalid/v1',secret:'WORKER_'+id.toUpperCase()+'_KEY',model:'sim'})
  writeFileSync(path.join(temp,'profiles.json'),JSON.stringify({providers:{demo:site('demo'),other:site('other')},roles:{general:'本地测试'}}))
  const api=await import(pathToFileURL(file))
  t.after(()=>{api.closeStorage();rmSync(temp,{recursive:true,force:true})})
  assert.equal(path.dirname(api.state),temp)
  return {api,env,hash:sha(result.outputFiles[0].contents)}
}
