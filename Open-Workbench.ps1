[CmdletBinding(DefaultParameterSetName='Live')]
param(
 [switch]$UrlOnly,
 [Parameter(ParameterSetName='Live')][string]$Job,
 [Parameter(ParameterSetName='Demo', Mandatory)][switch]$Demo
)
$ErrorActionPreference='Stop'
if($Demo){
 # The rehearsal always uses this archive, even when an online plugin is installed.
 $entry=Join-Path $PSScriptRoot 'plugins\relay-workers\demo.mjs'
}else{
 $homePath=if($env:CODEX_HOME){$env:CODEX_HOME}else{Join-Path ([Environment]::GetFolderPath('UserProfile')) '.codex'}
 $installed=Join-Path $homePath 'plugins\cache\relay-local-v2\relay-workers\2.0.0\server.mjs'
 $entry=if(Test-Path -LiteralPath $installed -PathType Leaf){$installed}else{Join-Path $PSScriptRoot 'plugins\relay-workers\server.mjs'}
}
if(!(Test-Path -LiteralPath $entry -PathType Leaf)){throw '工作台入口缺失。请完整解压测试包后再运行。'}
$node=Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if(!$node){throw '未找到 node.exe。请安装 Node.js 24 或更高版本，重新打开终端后再试。'}
$version=& $node.Source -p 'process.versions.node'
if($LASTEXITCODE -ne 0 -or $version -notmatch '^(\d+)\.' -or [int]$Matches[1] -lt 24){throw '工作台需要 Node.js 24 或更高版本。'}
$argvList=@($entry,'panel')
if($Job){
 if($Job -notmatch '^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$'){throw '无效任务 ID'}
 $argvList+=$Job
}
$url=(& $node.Source @argvList | Out-String).Trim()
if($LASTEXITCODE -ne 0 -or $url -notmatch '^http://127\.0\.0\.1:(\d{4,5})/w/[a-f0-9-]{36}/(#[a-f0-9-]{36})?$'){throw '本机工作台未能启动。请在 PowerShell 中重试，查看启动错误。'}
$port=[int]$Matches[1]
if($port -lt 1024 -or $port -gt 65535){throw '工作台返回了无效的本地端口。'}
if($UrlOnly){$url;return}
Start-Process -FilePath $url
