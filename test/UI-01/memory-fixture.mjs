import {build} from 'esbuild'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs'
import {randomUUID} from 'node:crypto'
import path from 'node:path'
import {pathToFileURL} from 'node:url'

export async function temporaryMemory(t){
  const root=mkdtempSync(path.join(import.meta.dirname,'memory-test-'))
  const env={PATH:process.env.PATH,HOME:root,USERPROFILE:root,TMPDIR:root,APPDATA:root,LOCALAPPDATA:root}
  const previous={...process.env}
  Object.assign(process.env,env)
  let api
  t.after(()=>{
    api?.closeStorage()
    for(const key of Object.keys(env)){
      if(previous[key]===undefined)delete process.env[key]
      else process.env[key]=previous[key]
    }
    rmSync(root,{recursive:true,force:true})
  })
  writeFileSync(path.join(root,'profiles.json'),JSON.stringify({
    providers:{demo:{baseURL:'https://demo.example.invalid/v1',secret:'WORKER_DEMO_KEY',model:'sim',backend:'codex'}},roles:{general:'模拟'}
  }))
  const file=path.join(root,'api.mjs')
  await build({stdin:{resolveDir:process.cwd(),contents:`
    export {deskAction,listJobs,describe} from './src/application/workbench.js'
    export {store,closeStorage} from './src/storage/database.js'
    export {state,jobInput} from './src/policy.js'
    export {create,persist,factsSince,memoryAction} from './src/state.js'
    export {localMemoryAction} from './src/memory/local.js'
    export {collectMemoryExport} from './frontend/components/task-memory.js'
  `},bundle:true,platform:'node',format:'esm',packages:'external',outfile:file})
  api=await import(pathToFileURL(file).href)
  assert.equal(path.dirname(api.state),root)
  const newTask=()=>api.create(randomUUID(),api.jobInput.parse({task:'记忆校验',classification:'public',approved_providers:['demo']}),'demo',new Map())
  const job=newTask(),job_id=job.id
  const memory=(op,fields)=>api.memoryAction({op,job_id,...fields})
  const add=(text,fields)=>memory('add',{text,...fields})
  const local=(op,fields)=>api.localMemoryAction({op,job_id,...fields})
  const page=fields=>local('task_page',fields)
  return {api,env,newTask,job,job_id,add,memory,local,page}
}
