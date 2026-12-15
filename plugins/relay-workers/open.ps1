param(
 [Parameter(Mandatory)][ValidatePattern('^[a-f0-9-]{36}$')][string]$JobId,
 [Parameter(Mandatory)][string]$Node
)
$ErrorActionPreference='Stop'
$server=Join-Path $PSScriptRoot 'server.mjs'
if(!(Test-Path -LiteralPath $server) -or [IO.Path]::GetFileName($Node) -ine 'node.exe'){throw 'Missing runtime'}
$wt=Join-Path $env:LOCALAPPDATA 'Microsoft\WindowsApps\wt.exe'
if(Test-Path -LiteralPath $wt){
 $argsText='-w new new-tab --title "Codex - Confirm" "'+$Node+'" "'+$server+'" attend '+$JobId
 Start-Process -FilePath $wt -ArgumentList $argsText -WindowStyle Normal
}else{
 Start-Process -FilePath $Node -ArgumentList ('"'+$server+'" attend '+$JobId) -WindowStyle Normal
}
