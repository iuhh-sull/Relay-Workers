// Bundled test modules use external dependencies. Resolve them from this
// repository without leaving state in the source tree after a killed test.
import {mkdtempSync,symlinkSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
const base=tmpdir();
export function testTemp(prefix){
 const dir=mkdtempSync(join(base,'relay-'+prefix));
 try{symlinkSync(resolve(import.meta.dirname,'../node_modules'),join(dir,'node_modules'),'junction')}
 catch(e){rmSync(dir,{recursive:true,force:true});throw e}
 return dir;
}
