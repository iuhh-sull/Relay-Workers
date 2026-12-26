// Run with RELAY_TEST_PLAYWRIGHT and RELAY_TEST_BROWSER pointing to local files.
import test from 'node:test'
import assert from 'node:assert/strict'
import {sandbox} from '../demo/helpers.mjs'
import {systemChrome,checkWorkbench} from './browser.mjs'

test('离线工作台全流程 · Chrome',{timeout:90000},async t=>{
  const {env}=sandbox(t)
  const browser=await systemChrome(env)
  t.after(()=>browser.close())
  const page=await browser.newPage({locale:'zh-CN',viewport:{width:1440,height:960},serviceWorkers:'block'})
  page.setDefaultTimeout(7500)
  assert.ok(await checkWorkbench(page)>0)
})
