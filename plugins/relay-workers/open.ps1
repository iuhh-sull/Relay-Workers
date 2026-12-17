param(
 [Parameter(Mandatory)][ValidatePattern('^[a-f0-9-]{36}$')][string]$JobId,
 [Parameter(Mandatory)][string]$Node,
 [switch]$Attach
)
$ErrorActionPreference='Stop'
$server=Join-Path $PSScriptRoot 'server.mjs'
if(!(Test-Path -LiteralPath $server) -or [IO.Path]::GetFileName($Node) -ine 'node.exe'){throw 'Missing runtime'}
if($Attach){
 if(!$env:RELAY_ATTACH_URL -or $env:RELAY_ATTACH_TOKEN -notmatch '^[a-f0-9]{64}$'){throw 'Missing terminal ticket'}
 # Start a fresh console so it inherits only this launcher's temporary
 # environment. An existing wt.exe process can reuse a stale environment.
 Start-Process -FilePath $Node -ArgumentList ('"'+$server+'" attach '+$JobId) -WindowStyle Normal -WorkingDirectory $PSScriptRoot
 return
}
$wt=Join-Path $env:LOCALAPPDATA 'Microsoft\WindowsApps\wt.exe'
if(Test-Path -LiteralPath $wt){
 $argsText='-w new new-tab --title "Codex - Confirm" "'+$Node+'" "'+$server+'" attend '+$JobId
 Start-Process -FilePath $wt -ArgumentList $argsText -WindowStyle Normal
}else{
 Start-Process -FilePath $Node -ArgumentList ('"'+$server+'" attend '+$JobId) -WindowStyle Normal
}
