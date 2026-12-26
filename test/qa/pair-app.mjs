// Only files and the two role prompts go to the workers. checks runs in a
// fresh offline sandbox on the actual two outputs. solution is rehearsal-only.
import {randomBytes} from 'node:crypto'

const contractPath='shared/contract.json'
const format=value=>JSON.stringify(value,null,2)+'\n'
export const files={
 'api/tasks.py':`def list_tasks(rows, query):
    # Each row has integer id and priority, string title and boolean done.
    return {"tasks": list(rows)}
`,
 'web/tasks.mjs':`export function queryFor(state, highOnly=false){
 return {}
}

export function render(payload, list, count){
 list.textContent=''
 count.textContent=''
}
`,
 [contractPath]:format({version:1,stateKey:'state',highKey:null,rowsKey:'tasks',countKey:'count'})
}

export function newContract(){
 const id=randomBytes(5).toString('hex')
 return format({version:2,stateKey:'view_'+id,highKey:'high_'+id,rowsKey:'results_'+id,countKey:'size_'+id})
}

const common='Read shared/contract.json now. The values are the exact wire keys. Use these literal keys in your code. No runtime file access, dependencies, server, network, or edits to other files. Keep existing function names. Finish with a short summary.'
const api='Only edit api/tasks.py. In list_tasks(rows, query), filter by query[stateKey]: all returns every task, open keeps done=False, done keeps done=True. Return only rowsKey (matching rows in input order, all row fields intact) and countKey (number matched). Do not mutate the input.'
const web='Only edit web/tasks.mjs as a browser ES module. Export synchronous queryFor(state, highOnly=false) returning a plain object with stateKey set to state (all, open or done, always include it). Export render(payload, list, count) setting list.textContent to titles from rowsKey, in order joined by a single newline without trailing newline, and count.textContent to the decimal string from countKey. Use only textContent on the two supplied elements. No HTML or global DOM.'
export const prompts={
 api:api+' '+common,
 web:web+' In this version ignore highOnly and omit highKey. '+common
}
const update='The user has changed the shared contract to v2. '+common+' Replace every old wire key with its current name. '
export const extra={
 api:update+api+' Additionally, if query.get(highKey) is the string "1", keep only tasks with integer priority 3. Combine this with state filtering. Absent highKey means all priorities.',
 web:update+web+' Include highKey with string value "1" in the query only when highOnly is true. Otherwise omit highKey.'
}

// Restrict generated source substitutions to the fixture's own key format.
function keys(contract){
 const {version,stateKey,highKey,rowsKey,countKey}=JSON.parse(contract)
 if(contract!==files[contractPath]){
  const id=/^view_([0-9a-f]{10})$/.exec(stateKey)?.[1]
  if(!id||version!==2||highKey!=='high_'+id||rowsKey!=='results_'+id||countKey!=='size_'+id)
   throw Error('invalid task contract')
 }
 return {stateKey,highKey,rowsKey,countKey}
}

export function solution(contract=files[contractPath]){
 const {stateKey,highKey,rowsKey,countKey}=keys(contract)
 return {
  'api/tasks.py':`def list_tasks(rows, query):
    state = query["${stateKey}"]
    items = [r for r in rows if state == "all" or r["done"] == (state == "done")]
${highKey?`    if query.get("${highKey}") == "1":
        items = [r for r in items if r["priority"] == 3]
`:''}    return {"${rowsKey}": items, "${countKey}": len(items)}
`,
  'web/tasks.mjs':`export function queryFor(state, highOnly=false){
 const query={${stateKey}:state}
${highKey?` if(highOnly)query.${highKey}='1'
`:''} return query
}

export function render(payload, list, count){
 list.textContent=payload.${rowsKey}.map(row=>row.title).join('\\n')
 count.textContent=String(payload.${countKey})
}
`
 }
}

// The JS query is serialized into Python. The rendered input is the real
// Python response, checked separately to catch two matching but wrong APIs.
export function checks(contract=files[contractPath]){
 const {stateKey,highKey,rowsKey,countKey}=keys(contract)
 const scenarios=[['all',false,[7,2,9,3]],['open',false,[7,3]],['done',false,[2,9]]]
 if(highKey)scenarios.push(['all',true,[7,9]],['open',true,[7]],['done',true,[9]])
 const rows=[
  {id:7,title:'Green tea',done:false,priority:3},
  {id:2,title:'<b>read</b>',done:true,priority:1},
  {id:9,title:'泳池',done:true,priority:3},
  {id:3,title:'Coffee',done:false,priority:2}
 ]
 return {
  'verify.py':`import json, subprocess
from copy import deepcopy
from pathlib import Path
from api.tasks import list_tasks

rows = json.loads('${JSON.stringify(rows)}')
cases = json.loads('${JSON.stringify(scenarios)}')
cases.append(["all", False, []])
request = json.dumps([[state, high] for state, high, _ in cases])
queries = json.loads(subprocess.check_output(["node", "verify.mjs", "query"], input=request.encode(), timeout=8))
assert len(queries) == len(cases)
outputs = []
for (state, high, ids), query in zip(cases, queries):
    expected = {"${stateKey}": state}
${highKey?`    if high:
        expected["${highKey}"] = "1"
`:''}    assert query == expected
    source = rows if ids else []
    items = deepcopy(source)
    result = list_tasks(items, query)
    assert items == source
    selected = [r for r in source if r["id"] in ids]
    assert result == {"${rowsKey}": selected, "${countKey}": len(selected)}
    assert type(result["${countKey}"]) is int
    outputs.append([result, "\\n".join(r["title"] for r in selected), str(len(selected))])
Path("outputs.json").write_text(json.dumps(outputs), encoding="utf8")
`,
  'verify.mjs':`import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {queryFor,render} from './web/tasks.mjs'

if(process.argv[2]==='query'){
 const cases=JSON.parse(readFileSync(0,'utf8'))
 process.stdout.write(JSON.stringify(cases.map(([state,high])=>queryFor(state,high))))
}else{
 const outputs=JSON.parse(readFileSync('outputs.json','utf8'))
 assert.equal(outputs.length,${scenarios.length+1})
 const list=Object.seal({textContent:'old'}),count=Object.seal({textContent:'old'})
 for(const [payload,titles,total] of outputs){
  render(payload,list,count)
  assert.equal(list.textContent,titles)
  assert.equal(count.textContent,total)
 }
 console.log('PAIR_OK')
}
`
 }
}
