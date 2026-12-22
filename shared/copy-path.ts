// Keep in sync with copy_parts in the isolated Python bridge. A path that
// can be traversed as a directory need not be valid as an uploaded file.
const reserved=/^(?:credentials?|auth|settings|secrets?|passwords?|tokens?|config\.toml|id_rsa|id_ed25519|con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i
const dangerous=/\.(?:dpapi|pem|key|pfx|p12|kdbx|env|lnk|url|bat|cmd|vbs|com|scr|exe|dll|msi|reg|hta|cpl|sys)$/i
const dotFiles=new Set(['.gitignore','.gitattributes','.editorconfig'])
// Business modules still pass through the normal content checks.
const sourceModule=/^(?:auth|settings)\.(?:[cm]?[jt]sx?|pyi?|vue|svelte|go|rs|java|kt|cs|rb|php|swift|[ch](?:pp)?)$/i
export function blockedCopyPath(s:string,directory=false){
 if(!s||s.length>200||/[<>:"\\|?*\x00-\x1f]/.test(s))return true
 const parts=s.split('/')
 const agents=parts.indexOf('.agents')
 if(agents>=0){
  const depth=parts.length-agents
  if(depth>1&&parts[agents+1]!=='skills'||!directory&&depth<4)return true
 }
 return parts.some((part,i)=>{
  const folder=directory||i<parts.length-1
  if(!part||/[. ]$/.test(part)||/^node_modules$/i.test(part)||dangerous.test(part))return true
  if(part.startsWith('.'))return i!==agents&&(folder||!dotFiles.has(part))
  if(folder?/^auth$/i.test(part):/^settings\.css$/i.test(part)||sourceModule.test(part))return false
  return reserved.test(part)
 })
}
