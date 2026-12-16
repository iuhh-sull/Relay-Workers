import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {ptyFixture,until} from './pty-fixture.mjs'

test('浏览器本人逐条审批，拒绝第一条、批准第二条，未外发规则，原任务正常回收',{timeout:40000},async t=>{
 const f=await ptyFixture(t,true)
 const {page}=await f.open('命令确认')
 await page.locator('#content [data-do=confirm]').waitFor()
 assert.ok((await page.locator('#content').textContent()).includes('never-share-rules'))
 await page.click('#content [data-do=confirm]')
 await page.click('#submit')
 const exists=n=>fs.existsSync(path.join(f.work,'file '+n))
 await page.waitForSelector('[data-do=rejectCommand]')
 assert.equal(exists(1),false)
 const first=f.record().context.approval.execution_id
 await page.click('[data-do=rejectCommand]')
 await until(()=>!!f.record().context.approval&&f.record().context.approval.execution_id!==first)
 assert.equal(exists(1),false)
 await page.click('[data-do=reviewCommand][data-arg="'+f.record().context.approval.execution_id+'"]')
 await page.locator('#fields').filter({hasText:'file 2'}).waitFor()
 assert.equal(exists(2),false)
 if(process.env.RELAY_COMMAND_SCREENSHOT)await page.screenshot({path:process.env.RELAY_COMMAND_SCREENSHOT})
 await page.click('#submit')
 await until(()=>f.record().status==='answered')
 assert.equal(exists(1),false)
 assert.ok(exists(2))
 assert.equal(f.record().result.answer,'REPLY_NO_3')
 assert.equal(f.record().context.approval,undefined)
 assert.doesNotMatch(JSON.stringify(f.requests),/never-share-rules/)
 assert.deepEqual(f.errors,[])
})
