[CmdletBinding()]
param(
 [ValidateSet('list','set','remove','restore','library')][string]$Action='list',
 [ValidatePattern('^[A-Za-z][A-Za-z0-9_.-]{1,63}$')][string]$Name
)
$ErrorActionPreference='Stop'
$VaultDir=Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'CodexWorkerVaultV2'
function Initialize-WorkerVault {
 if (!(Test-Path -LiteralPath $VaultDir)){
   $null=New-Item -Path $VaultDir -ItemType Directory
   $acl=Get-Acl -LiteralPath $VaultDir
   $acl.SetAccessRuleProtection($true,$false)
   foreach($sid in @([System.Security.Principal.WindowsIdentity]::GetCurrent().User, [System.Security.Principal.SecurityIdentifier]::new('S-1-5-18'))){
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
   }
   Set-Acl -LiteralPath $VaultDir -AclObject $acl
 }
 if ((Get-Item -LiteralPath $VaultDir).Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Invalid vault'}
}
function Get-WorkerPath([string]$Id){
 if($Id -cnotmatch '^[A-Z][A-Z0-9_.-]{1,63}$'){ throw 'Invalid variable name' }
 Join-Path $VaultDir ($Id+'.dpapi')
}
function Get-WorkerToken([Security.SecureString]$Value){
 if(!$Value -or !$Value.Length){throw 'Empty value'}
 $text=[Net.NetworkCredential]::new('',$Value).Password.Trim()
 if(!$text -or $text -match '[^!-~]'){throw 'Invalid value. Check for spaces or control characters.'}
 return $text
}
function Set-WorkerValue([string]$Id,[Security.SecureString]$Value){
 $clean=ConvertTo-SecureString -AsPlainText -Force -String (Get-WorkerToken $Value)
 try {
  Initialize-WorkerVault
  $p=Get-WorkerPath $Id
  $enc=ConvertFrom-SecureString -SecureString $clean
 } finally {$clean.Dispose()}
 $tmp=Join-Path $VaultDir ([guid]::NewGuid().ToString()+'.tmp')
 [IO.File]::WriteAllText($tmp,$enc,[Text.Encoding]::ASCII)
 if([IO.File]::Exists($p)){[IO.File]::Replace($tmp,$p,"$p.bak")}else{[IO.File]::Move($tmp,$p)}
}
function Read-WorkerValue([string]$Id){
 $p=Get-WorkerPath $Id
 if(![IO.File]::Exists($p)){throw 'Missing value'}
 $sec=ConvertTo-SecureString ([IO.File]::ReadAllText($p))
 try { Get-WorkerToken $sec } finally {$sec.Dispose()}
}
if ($Action -eq 'library'){return}
if($Action -eq 'list'){
 if(Test-Path -LiteralPath $VaultDir){Get-ChildItem -LiteralPath $VaultDir -Filter '*.dpapi' -File | Select-Object BaseName,LastWriteTime}
 return
}
if(!$Name){throw 'Missing -Name'}
$Name=$Name.ToUpperInvariant()
$p=Get-WorkerPath $Name
switch($Action){
 'set' {$sec=Read-Host -Prompt $Name -AsSecureString;try{Set-WorkerValue $Name $sec}finally{$sec.Dispose()}}
 'restore' {if(![IO.File]::Exists("$p.bak")){throw 'Backup missing'};[IO.File]::Replace("$p.bak",$p,"$p.previous")}
 'remove' {if ((Read-Host "Delete $Name and encrypted backups? Type DELETE") -ceq 'DELETE'){foreach($item in @($p,"$p.bak","$p.previous")){if(Test-Path -LiteralPath $item){Remove-Item -LiteralPath $item}}}}
}
