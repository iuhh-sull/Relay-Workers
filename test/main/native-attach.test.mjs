import test from 'node:test'
import assert from 'node:assert/strict'
import {fixture} from '../qa/fixture.mjs'

test('an interrupted job with a saved, explicitly resumable copy can open the native console',async t=>{
 const f=await fixture(`export {nativeConsole} from './frontend/components/console-layout.ts'`)
 t.after(f.close)
 const base={backend:'codex',live:false,can_native_attach:true,status:'interrupted',legacy:false,demo:false}
 assert.equal(f.api.nativeConsole(base),true)
 for(const status of ['awaiting_confirmation','queued','sleeping','completed','closed','failed','cancelled'])
  assert.equal(f.api.nativeConsole({...base,status}),false,status)
 assert.equal(f.api.nativeConsole({...base,can_native_attach:false}),false)
 assert.equal(f.api.nativeConsole({...base,legacy:true}),false)
 assert.equal(f.api.nativeConsole({...base,demo:true}),false)
 assert.equal(f.api.nativeConsole({...base,live:true,status:'answered',can_native_attach:false}),true)
})
