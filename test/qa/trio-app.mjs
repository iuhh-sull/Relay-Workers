// The QA worker sees only the prompt, its own cases and the shared contract.
// It must derive both the wire requests and the expected result order.
import {isDeepStrictEqual as equal} from 'node:util'
import {files} from './pair-app.mjs'

const initial=files['shared/contract.json']
const rows=[
 {id:41,title:'Tea',done:false,priority:1},
 {id:8,title:'Tea',done:false,priority:3},
 {id:25,title:'<notes>',done:true,priority:3},
 {id:2,title:'读书',done:false,priority:3},
 {id:13,title:'Finish',done:true,priority:2}
]

function schema(contract){
 if(contract===initial)return JSON.parse(initial)
 const data=JSON.parse(contract)
 const id=/^view_([a-f0-9]{10})$/.exec(data.stateKey)?.[1]
 if(!id||!equal(data,{version:2,stateKey:'view_'+id,highKey:'high_'+id,rowsKey:'results_'+id,countKey:'size_'+id}))
  throw Error('invalid audit contract')
 return data
}

export function prompt(contract=initial){
 const revised=schema(contract).version===2
 const inputs=rows.map(r=>[r.id,r.done,r.priority])
 return 'You are the independent black-box tester. Read shared/contract.json now. Edit only qa/cases.json. '+
  'Replace its contents with a JSON array and no comments. Do not create scripts or inspect implementation files. '+
  'Each input tuple is [integer ID, done boolean, priority integer]. In input order: '+JSON.stringify(inputs)+'. '+
  'Each case must have exactly four properties: state (string), highOnly (boolean), query (object), ids (array of expected integer IDs in input order). '+
  'For each state all (all tasks), open (done=false), done (done=true), include a case with highOnly=false. '+
  'The query must contain the literal field named by the current stateKey value with the state string. No response keys. '+
  (revised?'Add the three states again with highOnly=true, intersecting each state filter with priority equal to 3. '+
   'Only when highOnly=true, also set the literal field named by highKey to the string "1" in query. Use only current keys. Six cases total.':
   'No additional query fields. Three cases total.')+' Finish with a short summary.'
}

// Trusted fixture oracle. It is never included in an instruction or worker copy.
function expected(contract){
 const {stateKey,highKey}=schema(contract)
 const cases=[]
 for(const highOnly of highKey?[false,true]:[false]){
  for(const state of ['all','open','done']){
   const query={[stateKey]:state}
   if(highOnly)query[highKey]='1'
   const ids=rows.filter(r=>(!highOnly||r.priority===3)&&(state==='all'||r.done===(state==='done'))).map(r=>r.id)
   cases.push({state,highOnly,query,ids})
  }
 }
 return cases
}

export function sample(contract=initial){
 return JSON.stringify(expected(contract),null,2)+'\n'
}

export function checks(contract,casesText){
 const required=expected(contract)
 if(typeof casesText!=='string'||Buffer.byteLength(casesText)>16384)throw Error('invalid audit file')
 const cases=JSON.parse(casesText)
 if(!Array.isArray(cases)||cases.length!==required.length||!required.every(row=>cases.some(item=>equal(item,row))))
  throw Error('invalid audit vectors')
 // Worker data stays in JSON files and stdin. Only the trusted fixed rows
 // are embedded in this driver. Use a fresh disconnected sandbox.
 return {
  'audit.py':`import json, subprocess
from copy import deepcopy
from pathlib import Path
from api.tasks import list_tasks

rows = json.loads('${JSON.stringify(rows)}')
cases = json.loads(Path('qa/cases.json').read_text(encoding='utf8'))
schema = json.loads(Path('shared/contract.json').read_text(encoding='utf8'))

def web(action, payload):
    return subprocess.check_output(['node', 'audit.mjs', action], input=json.dumps(payload).encode(), timeout=8)

queries = json.loads(web('query', cases))
assert len(queries) == len(cases)
outputs = []
by_id = {row['id']: row for row in rows}
for case, query in zip(cases, queries):
    assert query == case['query']
    source = deepcopy(rows)
    result = list_tasks(source, query)
    assert source == rows
    selected = [by_id[key] for key in case['ids']]
    count = len(selected)
    assert result == {schema['rowsKey']: selected, schema['countKey']: count}
    assert type(result[schema['countKey']]) is int
    outputs.append([result, '\\n'.join(r['title'] for r in selected), str(count)])
assert web('render', outputs) == b'OK'
print('AUDIT_OK')
`,
  'audit.mjs':`import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {queryFor,render} from './web/tasks.mjs'

const cases=JSON.parse(readFileSync(0,'utf8'))
if(process.argv[2]==='query'){
 process.stdout.write(JSON.stringify(cases.map(({state,highOnly})=>queryFor(state,highOnly))))
}else{
 const list=Object.seal({textContent:''}),count=Object.seal({textContent:''})
 for(const [payload,text,total] of cases){
  list.textContent=count.textContent='stale'
  render(payload,list,count)
  assert.equal(list.textContent,text)
  assert.equal(count.textContent,total)
 }
 process.stdout.write('OK')
}
`
 }
}
