// Shared wire format for the local workbench and its WSL image builder.
export const ubuntuPackage=/^[a-z0-9][a-z0-9.+-]{1,127}$/
const project='[a-z0-9](?:[a-z0-9._-]{0,78}[a-z0-9])?'
const version='[0-9][a-z0-9.]{0,47}'
export const pypiSpec=new RegExp('^'+project+'(?:=='+version+')?$')
export const pypiLock=new RegExp('^'+project+'=='+version+' --hash=sha256:[0-9a-f]{64}$')
