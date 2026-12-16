import {randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {sha} from './fixture.mjs';

// Capture both events around a real, local Node test invocation in the disposable fixture.
export function ledgerTest(tmp){
  const command='node --test ledger.test.mjs',seconds=10;
  const event={command,tool:'run',execution_id:randomUUID().replaceAll('-',''),
    arguments_sha256:sha(JSON.stringify({command,seconds}))};
  const evidence=[{...event,state:'started'}];
  const test=spawnSync(process.execPath,['--test','ledger.test.mjs'],{
    cwd:tmp,env:{HOME:tmp,USERPROFILE:tmp,TMPDIR:tmp},timeout:seconds*1000,encoding:'utf8'
  });
  if(test.error&&test.error.code!=='ETIMEDOUT')throw test.error;
  const result={code:test.status,timeout:test.error?.code==='ETIMEDOUT',
    stdout:test.stdout,stderr:test.stderr,signal:test.signal};
  evidence.push({...event,...result,state:test.error?'failed':'finished',result_sha256:sha(JSON.stringify(result))});
  return {command,evidence,test};
}
