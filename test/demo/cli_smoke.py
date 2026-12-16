"""Exercise the pinned Linux CLI and the packaged PTY with local synthetic data.

Linux-only. Requires the checked public binary in development/tools/cli-rehearsal.
The CLI sees a new data home and a dedicated work directory. No account, remote
endpoint, project material, or application code is provided to the CLI.
"""
from pathlib import Path
import os
import time
import tempfile
import json
import base64
import sys
import re
import subprocess
import uuid

HERE = Path(__file__).parent.resolve()
ROOT = HERE.parents[1]
BIN = ROOT / 'development/tools/cli-rehearsal/usr/local/bin'
PLUGIN = Path(os.environ.get('RELAY_TEST_PLUGIN',ROOT / 'dist/relay-workers')).resolve()
CLI = BIN / 'codex'
assert CLI.is_file()
mode = sys.argv[1] if len(sys.argv)>1 else 'default'
text='统计测试数字 2 和 3'
def encode(data):
    return base64.b64encode(data.encode()).decode()
def response(answer,model):
    item={'id':'msg_'+uuid.uuid4().hex,'role':'assistant','type':'message','status':'completed',
          'content':[{'type':'output_text','text':answer,'annotations':[]}]}
    if answer=='TOOL':
        item={'id':'ctc_'+uuid.uuid4().hex,'call_id':'call_'+uuid.uuid4().hex,
              'type':'custom_tool_call','status':'completed','namespace':'functions','name':'exec',
              'input':'text(await tools.mcp__box__write_file({"path":"sample.md","text":"hello"}))'}
    r={'id':'resp_'+uuid.uuid4().hex,'model':model,'object':'response','created_at':1,
       'status':'completed','output':[item],'usage':{'input_tokens':10,'output_tokens':4,'total_tokens':14}}
    events=[dict(type='response.created',response=dict(r,status='in_progress',output=[])),
            dict(type='response.output_item.added',output_index=0,item=dict(item,status='in_progress',content=[])),
            dict(type='response.output_text.delta',output_index=0,item_id=item['id'],content_index=0,delta=answer),
            dict(type='response.output_item.done',output_index=0,item=item),
            dict(type='response.completed',response=r)]
    if answer=='TOOL':
        events[1]['item']=dict(item,status='in_progress',input='')
        events[2]=dict(type='response.custom_tool_call_input.delta',output_index=0,item_id=item['id'],delta=item['input'])
    return ''.join('event: '+e['type']+'\ndata: '+json.dumps(dict(e,sequence_number=i))+'\n\n' for i,e in enumerate(events))
def exercise(root):
    work=root/'project'
    work.mkdir()
    tmp=root/'temp'
    tmp.mkdir()
    os.environ.clear()
    os.environ.update(PATH=str(BIN)+':/usr/bin:/bin', HOME=str(root), TMPDIR=str(tmp),
                      CODEX_HOME=str(root), LANG='C.UTF-8', NO_PROXY='localhost,127.0.0.1',
                      HTTPS_PROXY='http://127.0.0.1:1', HTTP_PROXY='http://127.0.0.1:1')
    os.chdir(work)
    assert '0.177.4' in subprocess.check_output([CLI,'--version'],text=True)
    # Only translate the in-image paths to their disposable equivalents.
    src=(PLUGIN/'sandbox/client.py').read_text()
    src=src.replace("'/usr/local/bin/codex'",repr(str(CLI))).replace("'/work'",repr(str(work)))
    src=src.replace("dir='/tmp'",'dir='+repr(str(root))).replace("'/tmp/relay-events-'",repr(str(root/'relay-events-')))
    box=root/'box.py'
    bridge=(PLUGIN/'sandbox/bridge.py').read_text().replace("'/work'",repr(str(work)))
    bridge=bridge.replace("'/tmp/relay-events-'",repr(str(root/'relay-events-')))
    box.write_text(bridge)
    src=src.replace("'/tmp/bridge.py'",repr(str(box)))
    mod={}
    exec(compile(src,'client.py','exec'),mod)
    if len(sys.argv)>2 and sys.argv[2]=='direct':
        original=mod['arguments']
        def direct(q,port,eid):
            a=original(q,port,eid)
            return a[:1]+['-c','features.code_mode=false','-c','features.code_mode_only=false','-c','features.tool_search=false','-c','features.tool_search_always_defer_mcp_tools=false']+a[1:]
        mod['arguments']=direct
    params=dict(model='gpt-6.3-astra',access=mode if mode in ('read','exec') else '',confirmedPrompt=text,search=False)
    if mode in ('high','persistent','ultra','xhigh','max','low','minimal','medium','none'):params['effort']=mode
    terminal=mod['Terminal'](params)
    try:
        frames=[]
        out=bytearray()
        keys=''
        requests=[]
        until=time.monotonic()+12
        while time.monotonic()<until:
            e=terminal.poll(dict(rows=34,cols=110,frames=frames,keys=encode(keys)))
            frames=[]
            keys=''
            cli=base64.b64decode(e['terminal'])
            out.extend(cli)
            # Answer PTY cursor position queries as a terminal emulator does.
            if b'\x1b[6n' in cli:
                keys+='\x1b[1;1R'
            if e.get('events'):print('events',[(x['tool'],x['state']) for x in e['events']],flush=True)
            if e['request']:
                body=json.loads(base64.b64decode(e['request']['body']))
                tools=[t.get('type') for t in body.get('tools',[])]
                print('local request',mode,body['model'],body.get('reasoning'),tools,'schema',list((body.get('text') or {}).get('format',{}).get('schema',{}).get('properties',{})),'roles',[(e.get('role'),len(str(e.get('content'))),text in str(e.get('content'))) for e in body.get('input',[])][-5:],flush=True)
                if not requests:
                    print('format',sorted(body),'tool names',[(t.get('namespace'),t.get('name')) for t in body.get('tools',[])],
                          'declared', 'mcp__box' in str(body),'box tools','read_file' in str(body),'signals',
                          [(t,str(body).lower().count(t)) for t in ('ultra','persistent','higher','xhigh','functions.exec')])
                if not requests:
                    meta=json.loads(body.get('client_metadata',{}).get('x-codex-turn-metadata','{}'))
                    print('metadata', {k:v for k,v in meta.items() if k in ('reasoning_effort','model','model_slug','reasoning')},list(meta),flush=True)
                    print('observed', [(name,t[:160]) for name,t in [(name,str(value)) for name,value in body.items()] if 'ultra' in t.lower() and name!='client_metadata'], [(k, re.findall('.{0,24}ultra.{0,21}',v.lower())) for k,v in body.get('client_metadata',{}).items() if isinstance(v,str) and 'ultra' in v.lower()],flush=True)
                    print('forms',[(t.get('type'),t.get('name'),[(m.get('type'),m.get('name')) for m in t.get('tools',[])]) for i in body['input'] for t in i.get('tools',[])], 'ultra signals',[(i.get('type'),list(i)) for i in body['input'] if 'ultra' in str(i).lower()], 'metadata fields',list(body.get('client_metadata',{})),flush=True)
                assert body['model']==params['model'] and body['stream'] is True
                title=bool(body.get('text',{}).get('format',{}).get('schema',{}).get('properties',{}).get('title'))
                if not title:
                    requests.append(body)
                sample='{"title":"合成演练"}' if title else 'SIMULATION_OK_5'
                if mode=='exec' and not title:
                    if len(requests)==1:sample='TOOL'
                    else:print('received tool', [(i['type'],str(i['output'])[:280]) for i in body['input'] if i.get('output')],flush=True)
                frames=[dict(code=200,end=True,data=encode(response(sample,body['model'])))]
            if b'SIMULATION_OK_5' in out and requests:
                if mode=='exec':
                    assert (work/'sample.md').read_text()=='hello'
                print('official CLI received local SSE answer',flush=True)
                return
            if e.get('finished'):
                print('official CLI exited',e.get('code'))
                break
        cleaned=re.sub(r'\x1b\[[0-?]*[ -/]*[@-~]','',out.decode(errors='replace'))
        print('startup output',repr(cleaned[-420:]))
        raise RuntimeError('local request/reply not observed')
    finally:
        terminal.close()

previous=Path.cwd()
with tempfile.TemporaryDirectory(dir=HERE,prefix='cli-') as temp:
    try:exercise(Path(temp))
    finally:os.chdir(previous)
