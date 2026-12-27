[CmdletBinding()]
param(
 [switch]$UrlOnly,
 [switch]$Local,
 [string]$Job,
 [Parameter(DontShow)][switch]$Demo
)
$ErrorActionPreference='Stop'
if($PSBoundParameters.ContainsKey('Demo')){throw '正式版不支持旧的 -Demo 参数，工作台未启动。'}
$homePath=if($env:CODEX_HOME){$env:CODEX_HOME}else{Join-Path ([Environment]::GetFolderPath('UserProfile')) '.codex'}
$entry=Join-Path $PSScriptRoot 'plugins\relay-workers\server.mjs'
if(!$Local){
 foreach($release in @('2.7.0','2.6.0','2.5.0','2.4.2','2.4.1','2.4.0','2.3.1')){
   $installed=Join-Path $homePath "plugins\cache\relay-local-v2\relay-workers\$release\server.mjs"
   if(Test-Path -LiteralPath $installed -PathType Leaf){$entry=$installed;break}
 }
}
if(!(Test-Path -LiteralPath $entry -PathType Leaf)){throw '工作台入口缺失。请完整解压后再运行。'}
$node=Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if(!$node){throw '未找到 node.exe。请安装 Node.js 24 或更高版本，重新打开终端后再试。'}
$version=& $node.Source -p 'process.versions.node'
if($LASTEXITCODE -ne 0 -or $version -notmatch '^(\d+)\.' -or [int]$Matches[1] -lt 24){throw '工作台需要 Node.js 24 或更高版本。'}
$versionFile=Join-Path (Split-Path -Parent $entry) '.codex-plugin/plugin.json'
$pluginVersion=if(Test-Path -LiteralPath $versionFile -PathType Leaf){(Get-Content -LiteralPath $versionFile -Raw -Encoding UTF8 | ConvertFrom-Json).version}else{'2.7.0'}
if(!$UrlOnly){Write-Host "Relay Workers $pluginVersion · 启动入口 $entry"}
$argvList=@($entry,'panel')
if($Job){
 if($Job -notmatch '^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$'){throw '无效任务 ID'}
 $argvList+=$Job
}
$url=(& $node.Source @argvList | Out-String).Trim()
if($LASTEXITCODE -ne 0 -or $url -notmatch '^http://127\.0\.0\.1:(\d{4,5})/w/([a-f0-9-]{36})/(#[a-f0-9-]{36})?$'){throw '本机工作台未能启动。请在 PowerShell 中重试，查看启动错误。'}
$port=[int]$Matches[1]
$instance=$Matches[2]
if($port -lt 1024 -or $port -gt 65535){throw '工作台返回了无效的本地端口。'}
if($Local){
 $control=if($env:LOCALAPPDATA){$env:LOCALAPPDATA}else{[Environment]::GetFolderPath('LocalApplicationData')}
 $address=Join-Path $control 'CodexWorkersV2/desk.json'
 try {$desk=Get-Content -LiteralPath $address -Raw -Encoding UTF8 | ConvertFrom-Json}
 catch {throw '无法核对正在运行的工作台入口，请重新启动本地工作台。'}
 if($desk.port -ne $port -or $desk.instance -ne $instance -or !$desk.entry -or
    [IO.Path]::GetFullPath($desk.entry) -ne [IO.Path]::GetFullPath($entry)){
  throw '已有工作台来自其他目录或旧版。请先保存任务并正常退出原后台，再用 -Local 启动。原后台未停止。'
 }
}
if($UrlOnly){$url;return}
Start-Process -FilePath $url
