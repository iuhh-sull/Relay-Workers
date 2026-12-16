"""Actual frontend CLI checks, with no account, inference or outbound sockets.

Linux. Run from project root, after obtaining the optional development fixtures:
python3 -B test/clients/test_official.py -v
"""
import hashlib
import http.client
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
import uuid

HERE=Path(__file__).resolve().parent
ROOT=HERE.parents[1]
TOOLS=ROOT/'development/tools/clients'
SOURCE=ROOT/'development/research/clients'
PLUGIN=Path(os.environ.get('RELAY_TEST_PLUGIN', ROOT/'dist/relay-workers')).resolve()
CLIENT=PLUGIN/'client.mjs'
POLICY=PLUGIN.parents[1]/'clients/policy.example.json'
if not POLICY.exists():
    POLICY=ROOT/'release/clients/policy.example.json'
NODE=Path(shutil.which('node')).resolve()
NAME='relay-restricted'


def digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream,'sha256').hexdigest()


@unittest.skipUnless(sys.platform=='linux','Linux seccomp 和 Linux CLI 专项')
class OfficialClients(unittest.TestCase):
    def setUp(self):
        temp=tempfile.TemporaryDirectory(prefix='客户端 离线-',dir=HERE)
        self.addCleanup(temp.cleanup)
        self.base=Path(temp.name)
        folders={k:str(self.base/k.lower()) for k in ('HOME','LOCALAPPDATA','XDG_DATA_HOME',
            'XDG_STATE_HOME','XDG_CONFIG_HOME','XDG_CACHE_HOME','DSH_HOME','CLAUDE_CONFIG_DIR',
            'CODEX_HOME','TMPDIR')}
        for target in folders.values():
            Path(target).mkdir()
        self.env={**folders,'PATH':str(NODE.parent)+':/usr/bin:/bin',
            'USERPROFILE':folders['HOME'],'LANG':'C.UTF-8','TERM':'dumb','NO_COLOR':'1',
            'DO_NOT_TRACK':'1','DISABLE_AUTOUPDATER':'1','OPENCODE_DISABLE_AUTOUPDATE':'true',
            'OPENCODE_DISABLE_MODELS_FETCH':'true','OPENCODE_DISABLE_TELEMETRY':'true',
            'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC':'1'}
        self.workspace=self.base/'workspace'
        self.workspace.mkdir()
        self.policy=self.base/'policy.json'
        self.prefs=json.loads(POLICY.read_text())
        self.assertEqual(self.prefs['mode'],'live')
        self.mode='demo' if (PLUGIN/'demo.mjs').is_file() else 'live'
        self.prefs['mode']=self.mode
        self.env['RELAY_OFFLINE_MODE']=self.mode
        profile=json.loads((ROOT/'test/fixtures/profiles.json').read_text())['providers']['xingchi']
        data=['codex',profile['baseURL'],profile['secret'],False]
        binding=hashlib.sha256(json.dumps(data,separators=(',',':')).encode()).hexdigest()
        for entry in self.prefs['entries'].values():
            entry.update(provider='xingchi',model=profile['model'],destination=binding)
        self.save()
        self.live=Path(self.env['LOCALAPPDATA'])/'CodexWorkersV2'
        self.demo=Path(self.env['LOCALAPPDATA'])/'CodexWorkersV2-Demo'
        self.data=self.demo if self.mode=='demo' else self.live
        if self.mode=='live':
            self.data.mkdir(exist_ok=True)
            shutil.copyfile(ROOT/'test/fixtures/profiles.json',self.data/'profiles.json')
        self.marker=self.data/'client-access.sqlite'
        self.assertTrue(CLIENT.is_file(),str(CLIENT))

    def save(self):
        self.policy.write_text(json.dumps(self.prefs,ensure_ascii=False))
        self.policy.chmod(0o600)

    def tearDown(self):
        self.assertFalse((self.live if self.mode=='demo' else self.demo).exists())

    def required(self,file):
        if not file.exists():
            if os.environ.get('RELAY_REQUIRE_OFFICIAL')=='1':
                self.fail('缺少指定的独立测试工具 '+str(file))
            self.skipTest('需先准备独立测试工具 '+file.name)
        return file

    def binary(self,name):
        exe=self.required(TOOLS/name)
        release=json.loads((SOURCE/(name+'.json')).read_text())
        self.assertEqual(digest(exe),release['binary_sha256'])
        self.assertIn(release['version'],self.invoke(exe,'--version'))
        return exe

    def invoke(self,exe,*args,input=None):
        command=[sys.executable,'-I','-B',str(HERE/'offline.py'),str(exe),*map(str,args)]
        run=subprocess.run(command,cwd=self.workspace,env=self.env,input=input or '',text=True,
                           capture_output=True,timeout=35)
        self.assertEqual(run.returncode,0,(run.stdout+run.stderr)[-1500:])
        return run.stdout+run.stderr

    def config(self,key):
        return json.loads(self.invoke(NODE,CLIENT,'config',key,self.policy))

    def prepare(self,key):
        # Scope is bound only to future synthetic tasks by this new link.
        grant=json.loads(self.invoke(NODE,CLIENT,'prepare',key,'--mode',self.mode,'--access','dispatch','--provider','xingchi','--model','gpt-6.3-astra','--confirm'))
        self.assertEqual(grant['mode'],self.mode)
        self.assertFalse(grant['revoked'])
        return grant

    def test_exercise_offline_filter(self):
        out=self.invoke(sys.executable,'-I','-B','-c',
            'import socket\ntry: socket.socket()\nexcept PermissionError: print("offline")')
        self.assertEqual(out.strip(),'offline')

    def test_open_code_1_19_6_real_stdio_discovery(self):
        exe=self.binary('opencode-1.19.6')
        grant=self.prepare('opencode')
        self.env['OPENCODE_CONFIG']=grant['config']
        log=self.invoke(exe,'mcp','list')
        self.assertIn(NAME,log)
        self.assertIn('connected',log.lower())
        self.assertIn('serve opencode '+self.mode,log)
        self.assertTrue(self.marker.is_file())
        self.assertFalse((self.workspace/'opencode.jsonc').exists())

    def test_codex_0_177_4_temporary_override(self):
        exe=self.required(ROOT/'development/tools/cli-rehearsal/usr/local/bin/codex')
        self.assertIn('0.177.4',self.invoke(exe,'--version'))
        for entry in ['codex','codex-cli']:
            grant=self.prepare(entry)
            status=json.loads(self.invoke(exe,'-c',grant['override'],'mcp','get',NAME,'--json'))
            self.assertEqual(status['enabled_tools'],grant['tools'])
            self.assertEqual(status['transport']['args'],[str(CLIENT),'serve',entry,self.mode,grant['policy']])
        self.assertFalse((Path(self.env['CODEX_HOME'])/'config.toml').exists())

    def test_powershell_documented_preview_confirm_inspect_and_revoke(self):
        shell=self.required(ROOT/'development/tools/deploy-check/opt/microsoft/powershell/7/pwsh')
        codex=self.required(ROOT/'development/tools/cli-rehearsal/usr/local/bin/codex')
        self.env.update(RELAY_CLIENT=str(CLIENT),RELAY_CODEX=str(codex),
                        POWERSHELL_TELEMETRY_OPTOUT='1',POWERSHELL_UPDATECHECK='Off',
                        DOTNET_CLI_TELEMETRY_OPTOUT='1')
        script="""
$ErrorActionPreference = 'Stop'
$Client = $env:RELAY_CLIENT
$Options = @('prepare', 'codex', '--mode', $env:RELAY_OFFLINE_MODE, '--access', 'dispatch', '--provider', 'xingchi', '--model', 'gpt-6.3-astra')
$Preview = node $Client @Options | ConvertFrom-Json
if (!$Preview.preview) { throw 'Missing preview' }
$Grant = node $Client @Options --confirm | ConvertFrom-Json
if (!$Grant.matches_current) { throw 'Missing artifact' }
$Check = & $env:RELAY_CODEX -c $Grant.override mcp get relay-restricted --json | ConvertFrom-Json
if ($Check.transport.args[4] -ne $Grant.policy) { throw 'Wrong policy binding' }
$Revoked = node $Client revoke $Grant.link_id --mode $env:RELAY_OFFLINE_MODE --confirm | ConvertFrom-Json
if (!$Revoked.revoked) { throw 'Revocation failed' }
Write-Output 'local-powershell-ok'
"""
        out=self.invoke(shell,'-NoLogo','-NoProfile','-NonInteractive','-Command',script)
        self.assertIn('local-powershell-ok',out)
        self.assertFalse((Path(self.env['CODEX_HOME'])/'config.toml').exists())

    def test_claude_code_2_1_347_local_connection_and_removal(self):
        exe=self.binary('claude-2.1.347')
        grant=self.prepare('claude-code')
        config=json.loads(Path(grant['config']).read_text())['mcpServers'][NAME]
        self.invoke(exe,'mcp','add-json','--scope','local',NAME,json.dumps(config))
        log=self.invoke(exe,'mcp','get',NAME)
        self.assertIn('Connected',log)
        self.assertIn('serve claude-code '+self.mode,log)
        self.assertTrue(self.marker.is_file())
        self.assertFalse((self.workspace/'.mcp.json').exists())
        self.invoke(exe,'mcp','remove','--scope','local',NAME)
        self.assertNotIn(NAME,self.invoke(exe,'mcp','list'))

    def test_claude_code_project_file_requires_owner_approval(self):
        exe=self.binary('claude-2.1.347')
        (self.workspace/'.mcp.json').write_text(json.dumps(self.config('claude-code')))
        self.assertIn('Pending approval',self.invoke(exe,'mcp','list'))
        self.assertFalse(self.marker.exists())

    def test_agy_1_5_31_global_mcp_management_and_acp_initialize(self):
        exe=self.binary('agy-1.5.31')
        grant=self.prepare('agy')
        self.assertEqual(Path(grant['config']).parent,Path(grant['workspace'])/'.agents')
        config=json.loads(Path(grant['config']).read_text())
        item=config['mcpServers'][NAME]
        self.assertEqual(item['enabledTools'],grant['tools'])
        directory=self.workspace/'.agents'
        directory.mkdir()
        (directory/'mcp_config.json').write_text(json.dumps(config))
        self.assertNotIn(NAME,self.invoke(exe,'mcp','list'))
        path=Path(self.env['HOME'])/'.gemini/config/mcp_config.json'
        path.parent.mkdir(parents=True)
        path.write_text(json.dumps(config))
        listed=self.invoke(exe,'mcp','list')
        for token in (NAME,'stdio','enabled','client.mjs serve agy '+self.mode,grant['policy']):
            self.assertIn(token,listed)
        self.invoke(exe,'mcp','disable',NAME)
        self.assertIn('disabled',self.invoke(exe,'mcp','list'))
        self.invoke(exe,'mcp','enable',NAME)
        self.assertEqual(json.loads(path.read_text()),config)
        self.invoke(exe,'mcp','remove',NAME)
        self.assertNotIn(NAME,self.invoke(exe,'mcp','list'))
        # ACP startup does not send a prompt or open an agent session.
        request={'jsonrpc':'2.0','id':1,'method':'initialize','params':{
            'protocolVersion':1,'clientCapabilities':{},'clientInfo':{'name':'local-test','version':'1'}}}
        ready=self.invoke(exe,'acp','--disable-telemetry','--add-dir',grant['workspace'],
                          input=json.dumps(request)+'\n')
        self.assertIn('Antigravity ACP Server',ready)
        self.assertFalse(self.marker.exists())

    def test_deepseek_harness_0_3_0_rc2_native_patch_and_plugin(self):
        harness=TOOLS/'harness'
        node=self.required(harness/'node_modules/node-linux-x64/bin/node')
        dsh=self.required(harness/'node_modules/@deepseek-ai/dsh/lib/bin.js')
        self.assertIn('v24.22.3',self.invoke(node,'--version'))
        self.assertIn('0.3.0-rc.2',self.invoke(node,dsh,'--version'))
        overlay=self.workspace/'relay.cordis.yml'
        overlay.write_text(json.dumps(self.config('deepseek')))
        merged=self.invoke(node,dsh,'web','--patch',overlay,'--dump-config')
        self.assertIn('mcp-relay-restricted',merged)
        self.assertIn('serverName: relay-restricted',merged)
        self.assertIn('toolCallTimeoutMs: 130000',merged)
        response=json.loads(self.invoke(node,HERE/'harness-probe.mjs',harness,overlay))
        self.assertEqual(response['scope'],'DENIED')
        self.assertEqual(response['registration'],
            ['mcp__relay-restricted__'+name for name in self.prefs['entries']['deepseek']['tools']])
        self.assertTrue(self.marker.exists())

    def test_deepseek_native_shared_task_handoff(self):
        harness=TOOLS/'harness'
        node=self.required(harness/'node_modules/node-linux-x64/bin/node')
        # The isolated test desk is the sole listener, reachable only
        # on its random loopback port. The third-party client remains offline.
        server=PLUGIN/('demo.mjs' if self.mode=='demo' else 'server.mjs')
        desk=subprocess.Popen([NODE,server,'desk'],env=self.env,cwd=self.workspace,
                              stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        try:
            marker=self.data/'desk.json'
            for _ in range(100):
                if marker.exists() or desk.poll() is not None:
                    break
                time.sleep(.05)
            settings=json.loads(marker.read_text())
            self.assertEqual(settings['pid'],desk.pid)
            base='/w/'+str(uuid.UUID(settings['instance']))+'/'
            origin='http://127.0.0.1:'+str(settings['port'])
            conn=http.client.HTTPConnection('127.0.0.1',settings['port'],timeout=10)
            self.addCleanup(conn.close)
            conn.request('GET',base)
            welcome=conn.getresponse()
            self.assertEqual(welcome.status,200)
            welcome.read()
            headers={'Content-Type':'application/json','Origin':origin,
                     'Cookie':welcome.getheader('Set-Cookie').split(';')[0]}
            def post(name,body):
                conn.request('POST',base+name,json.dumps(body),headers)
                answer=conn.getresponse()
                self.assertEqual(answer.status,200)
                return json.loads(answer.read())
            job=post('new',dict(task='离线合成 2 和 4',role='general',provider='xingchi',access='text'))
            job_id=job['id']
            command=['prepare','deepseek','--mode',self.mode,'--job',job_id,'--access','reply']
            preview=json.loads(self.invoke(NODE,CLIENT,*command))
            self.assertTrue(preview['preview'])
            permit=json.loads(self.invoke(NODE,CLIENT,*command,'--confirm'))
            op=str(uuid.uuid4())
            response=json.loads(self.invoke(node,HERE/'harness-probe.mjs',harness,permit['config'],job_id,op))
            self.assertEqual(response['receipt'],op)
            self.assertGreater(response['after'],response['before'])
            actual=post('detail',{'id':job_id})
            self.assertEqual(actual['event'],response['after'])
            self.assertEqual(actual['revision'],2)
            self.assertEqual(actual['status'],'awaiting_confirmation')
            self.assertFalse(actual['live'])
            stopped=json.loads(self.invoke(NODE,CLIENT,'revoke',permit['link_id'],'--mode',self.mode,'--confirm'))
            self.assertTrue(stopped['revoked'])
            inspect=json.loads(self.invoke(NODE,CLIENT,'prepare','deepseek','--mode',self.mode,'--access','inspect',
                                           '--job',job_id,'--confirm'))
            probe=json.loads(self.invoke(node,HERE/'harness-probe.mjs',harness,inspect['config'],job_id))
            self.assertEqual(probe['checked'],actual['event'])
            self.assertEqual(probe['registration'],['mcp__relay-restricted__worker_'+tool
                for tool in ('status','wait','events','usage','diagnostics')])
            self.assertEqual(post('detail',{'id':job_id})['event'],actual['event'])
            self.assertTrue(json.loads(self.invoke(NODE,CLIENT,'revoke',inspect['link_id'],'--mode',self.mode,'--confirm'))['revoked'])
            post('cancel',{'id':job_id})
        finally:
            desk.terminate()
            desk.wait(timeout=10)


if __name__=='__main__':
    unittest.main()
