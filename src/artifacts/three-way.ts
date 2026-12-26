import {diffArrays} from 'diff';

const MAX_MERGE_BYTES=2*1024*1024;

export type HunkChoice='copy'|'host'|'both';
export type MergeHunk={
 id:string;
 kind:'copy'|'conflict';
 host_line:number;
 base:string;
 host:string;
 copy:string;
};
type Segment=
 |{kind:'equal'|'host_only',lines:string[]}
 |{kind:'copy'|'conflict',id:string,host_line:number,base:string[],host:string[],copy:string[]};

export type ThreeWayAnalysis=
 |{can_merge:false,reason:'binary_or_too_large'|'invalid_utf8'}
 |{
  can_merge:true;
  clean:boolean;
  copy_hunks:number;
  conflict_hunks:number;
  hunks:MergeHunk[];
  apply:(choices?:Record<string,HunkChoice>)=>Buffer;
 };

type Edit={start:number,end:number,lines:string[]};

function decodeUtf8(buf:Buffer|null):string|null{
 if(!buf)return '';
 if(buf.length>MAX_MERGE_BYTES)return null;
 if(buf.includes(0))return null;
 try{return new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(buf)}
 catch{return null}
}

function splitLines(text:string):string[]{
 if(!text)return [];
 return text.match(/[^\n]*\n|[^\n]+/g)??[];
}

function extractEdits(base:string[],target:string[]):Edit[]{
 const edits:Edit[]=[];
 let pos=0;
 let open:Edit|undefined;
 const flush=()=>{if(open){edits.push(open);open=undefined}};
 for(const chunk of diffArrays(base,target)){
  if(!chunk.added&&!chunk.removed){
   flush();
   pos+=chunk.value.length;
   continue;
  }
  if(!open)open={start:pos,end:pos,lines:[]};
  if(chunk.removed){open.end+=chunk.value.length;pos+=chunk.value.length}
  if(chunk.added)open.lines.push(...chunk.value);
 }
 flush();
 return edits;
}

function overlaps(a:Edit,b:Edit):boolean{
 if(a.start===a.end&&b.start===b.end)return a.start===b.start;
 if(a.start===a.end)return b.start<=a.start&&a.start<=b.end;
 if(b.start===b.end)return a.start<=b.start&&b.start<=a.end;
 return a.start<b.end&&b.start<a.end;
}

function applySpan(base:string[],spanStart:number,spanEnd:number,edits:Edit[]):string[]{
 const out:string[]=[];
 let pos=spanStart;
 for(const edit of edits){
  if(edit.start>pos)out.push(...base.slice(pos,edit.start));
  out.push(...edit.lines);
  pos=edit.end;
 }
 if(spanEnd>pos)out.push(...base.slice(pos,spanEnd));
 return out;
}

function joinBoth(host:string[],copy:string[],eol='\n'):string[]{
 if(!host.length)return copy;
 if(!copy.length)return host;
 const last=host[host.length-1];
 if(last.endsWith('\n'))return [...host,...copy];
 return [...host.slice(0,-1),last+eol,...copy];
}

export function analyzeThreeWay(baseBuf:Buffer|null,hostBuf:Buffer|null,copyBuf:Buffer):ThreeWayAnalysis{
 if(copyBuf.length>MAX_MERGE_BYTES||(hostBuf&&hostBuf.length>MAX_MERGE_BYTES)||(baseBuf&&baseBuf.length>MAX_MERGE_BYTES))
  return {can_merge:false,reason:'binary_or_too_large'};
 if(copyBuf.includes(0)||(hostBuf&&hostBuf.includes(0))||(baseBuf&&baseBuf.includes(0)))
  return {can_merge:false,reason:'binary_or_too_large'};
 const baseText=decodeUtf8(baseBuf),hostText=decodeUtf8(hostBuf),copyText=decodeUtf8(copyBuf);
 if(baseText===null||hostText===null||copyText===null)return {can_merge:false,reason:'invalid_utf8'};

 const baseLines=splitLines(baseText);
 const hostLines=splitLines(hostText);
 const copyLines=splitLines(copyText);
 const hostEdits=extractEdits(baseLines,hostLines);
 const copyEdits=extractEdits(baseLines,copyLines);

 const segments:Segment[]=[];
 let i=0,j=0,basePos=0,hostLine=1,hid=0;

 const pushEqual=(from:number,to:number)=>{
  if(to<=from)return;
  const lines=baseLines.slice(from,to);
  segments.push({kind:'equal',lines});
  hostLine+=lines.length;
 };

 while(i<hostEdits.length||j<copyEdits.length){
  const h=hostEdits[i],c=copyEdits[j];
  if(h&&(!c||(!overlaps(h,c)&&h.start<c.start))){
   pushEqual(basePos,h.start);
   segments.push({kind:'host_only',lines:h.lines});
   hostLine+=h.lines.length;
   basePos=h.end;
   i++;
   continue;
  }
  if(c&&(!h||(!overlaps(h,c)&&c.start<h.start))){
   pushEqual(basePos,c.start);
   const baseSlice=baseLines.slice(c.start,c.end);
   segments.push({kind:'copy',id:'h'+(++hid),host_line:hostLine,base:baseSlice,host:baseSlice,copy:c.lines});
   hostLine+=baseSlice.length;
   basePos=c.end;
   j++;
   continue;
  }
  // Overlapping edits from both sides: expand span transitively.
  const hs:Edit[]=[h],cs:Edit[]=[c];
  let spanStart=Math.min(h.start,c.start),spanEnd=Math.max(h.end,c.end);
  i++;j++;
  let grew=true;
  while(grew){
   grew=false;
   const span:Edit={start:spanStart,end:spanEnd,lines:[]};
   while(i<hostEdits.length&&overlaps(span,hostEdits[i])){
    spanEnd=Math.max(spanEnd,hostEdits[i].end);
    hs.push(hostEdits[i++]);
    grew=true;
   }
   const span2:Edit={start:spanStart,end:spanEnd,lines:[]};
   while(j<copyEdits.length&&overlaps(span2,copyEdits[j])){
    spanEnd=Math.max(spanEnd,copyEdits[j].end);
    cs.push(copyEdits[j++]);
    grew=true;
   }
  }
  pushEqual(basePos,spanStart);
  const baseSlice=baseLines.slice(spanStart,spanEnd);
  const hostOut=applySpan(baseLines,spanStart,spanEnd,hs);
  const copyOut=applySpan(baseLines,spanStart,spanEnd,cs);
  if(hostOut.join('')===copyOut.join('')){
   segments.push({kind:'equal',lines:hostOut});
  }else{
   segments.push({kind:'conflict',id:'h'+(++hid),host_line:hostLine,base:baseSlice,host:hostOut,copy:copyOut});
  }
  hostLine+=hostOut.length;
  basePos=spanEnd;
 }
 pushEqual(basePos,baseLines.length);

 const hunks:MergeHunk[]=[];
 let copy_hunks=0,conflict_hunks=0;
 for(const seg of segments){
  if(seg.kind==='copy'||seg.kind==='conflict'){
   if(seg.kind==='copy')copy_hunks++;
   else conflict_hunks++;
   hunks.push({
    id:seg.id,kind:seg.kind,host_line:seg.host_line,
    base:seg.base.join(''),host:seg.host.join(''),copy:seg.copy.join('')
   });
  }
 }

 const fileEol=hostText.includes('\r\n')||(!hostText.includes('\n')&&copyText.includes('\r\n'))?'\r\n':'\n';
 const apply=(choices:Record<string,HunkChoice>={})=>{
  const out:string[]=[];
  for(const seg of segments){
   if('lines' in seg){out.push(...seg.lines);continue}
   const choice=choices[seg.id]??(seg.kind==='copy'?'copy':'host');
   if(choice==='copy')out.push(...seg.copy);
   else if(choice==='both')out.push(...joinBoth(seg.host,seg.copy,fileEol));
   else out.push(...seg.host);
  }
  return Buffer.from(out.join(''),'utf8');
 };

 return {can_merge:true,clean:conflict_hunks===0&&copy_hunks>0,copy_hunks,conflict_hunks,hunks,apply};
}
