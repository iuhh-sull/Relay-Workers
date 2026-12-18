// Canonical input for the browser preview and the local snapshotter. The
// digest is independent of discovery order, mtimes, and storage encoding.
export type ManifestRow={file:string,bytes:number,sha256:string}
export function canonicalManifest(items:ManifestRow[]){
 return JSON.stringify(items.map(({file,bytes,sha256})=>[file,bytes,sha256] as const)
  .sort(([a],[b])=>a===b?0:a<b?-1:1))
}
