import {testTemp} from '../temp.mjs'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash,randomUUID} from 'node:crypto';
import {build} from 'esbuild';

const root=path.resolve(import.meta.dirname,'../..');
export const reports=process.env.RELAY_QA_OUTPUT?path.resolve(process.env.RELAY_QA_OUTPUT):path.join(root,'development/acceptance');
export const sha=b=>createHash('sha256').update(b).digest('hex');

export async function fixture(extra=''){
  const tmp=testTemp('run-');
  const cleanup=()=>fs.rmSync(tmp,{recursive:true,force:true});
  try{
    for(const key of ['LOCALAPPDATA','APPDATA','HOME','TMPDIR','USERPROFILE'])process.env[key]=tmp;
    globalThis.fetch=async()=>{throw Error('QA 仅允许离线请求')};
    const sources=`
      export * from './src/state.js';
      export * from './src/terminal/index.js';
      export {closeWindows as closeFixtureWindows} from './src/transport/window.js';
      export {shared as fixtureCircuit} from './src/transport/circuit.js';
      export {jobInput,state,checkText,clean,validate} from './src/policy.js';
      export {store,transaction} from './src/storage/database.js';`+extra;
    const out=await build({
      stdin:{contents:sources,resolveDir:root},
      format:'esm',bundle:true,platform:'node',target:'node24',packages:'external',write:false,
      metafile:true
    });
    const code=out.outputFiles[0].contents;
    const file=path.join(tmp,'test.mjs');
    fs.writeFileSync(file,code);
    fs.writeFileSync(path.join(tmp,'profiles.json'),JSON.stringify({
      providers:{demo:{baseURL:'https://example.invalid/v1',secret:'WORKER_DEMO_KEY',model:'sim',backend:'codex'}},
      roles:{general:'offline'}
    }));
    const url=pathToFileURL(file).href;
    const api=await import(url);
    assert.equal(path.dirname(api.state),tmp);
    const make=(text='离线任务',effort='high')=>api.create(randomUUID(),api.jobInput.parse({
      task:text,classification:'public',approved_providers:['demo'],provider:'demo',effort,continuity:{enabled:true}
    }),'demo',new Map([['input.txt',Buffer.from(text)]]));
    const modules=Object.keys(out.metafile.inputs).filter(x=>x.startsWith('src/'));
    return {api,make,url,tmp,modules,sha256:sha(code),close(){
      // The request window and circuit use separate connections to gateway-v2.sqlite.
      api.closeFixtureWindows();
      api.fixtureCircuit.close();
      api.closeStorage();
      cleanup();
    }};
  }catch(e){cleanup();throw e}
}
