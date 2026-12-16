const forbidden=/(?:^|\/)(?:\.|node_modules$|(?:credentials?|auth|settings|secrets?|passwords?|tokens?|config\.toml|id_rsa|id_ed25519)(?:\.|\/|$)|(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|\/|$))|[<>:"\\|?*\x00-\x1f]|[. ](?:\/|$)|\.(?:dpapi|pem|key|pfx|p12|kdbx|env|lnk|url|bat|cmd|ps1|vbs|com|scr|exe|dll|msi|reg|hta|cpl|sys)$/i;
export function blockedCopyPath(s:string){
 return !s||s.length>200||s.startsWith('/')||s.includes('//')||s.endsWith('/')||forbidden.test(s.replace(/(^|\/)[.](gitignore|gitattributes|editorconfig)$/,'$1$2'))
}
