export type PatchPart={file:string,text:string,added:number,removed:number}
let last:{patch:string,parts:PatchPart[]}|undefined
// createTwoFilesPatch separates files with a plain ruler. Hunk lines always
// carry a prefix, including source lines that look like another file header.
// Index the verified, redacted preview. Only the selected file enters the
// expensive line matching and DOM rendering path.
export function patchIndex(patch:string):PatchPart[]{
 if(last?.patch===patch)return last.parts
 const starts=[...patch.matchAll(/^={67}\r?\n--- ([^\r\n\t]+)\t?\r?\n\+\+\+ ([^\r\n\t]+)\t?\r?\n(?=@@ )/gm)]
 const parts:PatchPart[]=[]
 if(starts.length>1&&starts[0].index===0){
  for(const [i,header] of starts.entries()){
   const text=patch.slice(header.index,starts[i+1]?.index??patch.length)
   const file=(header[2]==='/dev/null'?header[1]:header[2]).replace(/^[ab]\//,'')
   let added=0,removed=0
   for(let n=header[0].length;n<text.length;){
    if(text[n]==='+')added++
    else if(text[n]==='-')removed++
    const end=text.indexOf('\n',n)
    if(end<0)break
    n=end+1
   }
   parts.push({file,text,added,removed})
  }
 }
 last={patch,parts}
 return parts
}
