import {Marked} from 'marked'
import DOMPurify from 'dompurify'
import hljs from 'highlight.js/lib/core'
import bash from 'highlight.js/lib/languages/bash'
import javascript from 'highlight.js/lib/languages/javascript'
import typescript from 'highlight.js/lib/languages/typescript'
import python from 'highlight.js/lib/languages/python'
import json from 'highlight.js/lib/languages/json'
import diff from 'highlight.js/lib/languages/diff'
import css from 'highlight.js/lib/languages/css'
import xml from 'highlight.js/lib/languages/xml'
import sql from 'highlight.js/lib/languages/sql'
import {html,parse} from 'diff2html'
import {t} from './i18n.js'

export const escapeHTML=(value:unknown)=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]!)
const e=escapeHTML
for(const [key,lang] of Object.entries({bash,javascript,typescript,python,json,diff,css,xml,sql}))hljs.registerLanguage(key,lang)
const markdown=new Marked({gfm:true,async:false,renderer:{
  // Never construct a URL-bearing element, even in the detached parser.
  html:({text})=>e(text),
  image:({text})=>e(text?'[图片 · '+text+']':'[图片]'),
  link({href,tokens,text}){
    const title=this.parser.parseInline(tokens)
    return href===text?title:title+' <span class="plainUrl">('+e(href)+')</span>'
  },
  checkbox:({checked})=>checked?'☑ ':'☐ ',
  code({text,lang}){
    const language=lang?.trim().split(/\s+/)[0].toLowerCase()??''
    const code=language&&hljs.getLanguage(language)&&text.length<64000?
      hljs.highlight(text,{language,ignoreIllegals:true}).value:e(text)
    return '<pre><code class="hljs">'+code+'</code></pre>'
  }
}})
const tags=['p','span','br','hr','blockquote','h1','h2','h3','h4','h5','h6','ul','ol','li',
  'strong','em','del','s','ins','b','i','code','pre','table','thead','tbody','th','tr','td']
function safeFragment(html:string,diff=false){
  const fragment=DOMPurify.sanitize(html,{ALLOWED_TAGS:diff?[...tags,'div','label']:tags,ALLOWED_ATTR:['class','start','colspan'],
    ALLOW_DATA_ATTR:false,ALLOW_ARIA_ATTR:false,RETURN_DOM_FRAGMENT:true})
  if(!fragment)throw Error("无法显示格式化内容")
  return fragment
}
const rendered=new Map<string,string>()
function remember(text:string,value:string){
  if(text.length>48000||value.length>200000)return value
  if(rendered.size>=24)rendered.delete(rendered.keys().next().value!)
  rendered.set(text,value)
  return value
}
export function answerText(text:string,source:string){
  const plain=()=>'<div class="copyBlock"><pre>'+e(text)+'</pre><button type="button" data-do="copyBlock">'+e(t('复制'))+'</button></div>'
  if(!DOMPurify.isSupported||text.length>160000)return plain()
  const previous=rendered.get(text)
  const wrap=(body:string)=>body+'<button type="button" class="copyAnswer" data-do="copyAnswer" data-arg="'+e(source)+'">复制答复</button>'
  if(previous)return wrap(previous)
  try{
    const out=document.createElement('div')
    out.className='markdown'
    out.append(safeFragment(markdown.parse(text,{async:false})))
    for(const node of out.querySelectorAll('pre,table')){
      const block=document.createElement('div')
      block.className=node.localName==='pre'?'copyBlock codeBlock':'tableScroll'
      node.replaceWith(block)
      block.append(node)
      if(node.localName==='pre'){
        const copy=document.createElement('button')
        copy.type='button'
        copy.dataset.do='copyBlock'
        copy.textContent=t('复制代码')
        block.append(copy)
      }
    }
    return wrap(remember(text,out.outerHTML))
  }catch{return plain()}
}
export type Layout='line-by-line'|'side-by-side'
let lastDiff:{patch:string,layout:Layout,markup:string}|undefined
export function numberedDiff(patch:string,layout:Layout){
  if(!DOMPurify.isSupported)return
  if(lastDiff?.patch===patch&&layout===lastDiff.layout)return lastDiff.markup
  if(patch.length>500000||new TextEncoder().encode(patch).length>500000||patch.split('\n',7001).length>7000)
    return '<details class="largePatch"><summary>大补丁 · 展开纯文本</summary><pre>'+e(patch)+'</pre></details>'
  try{
    const files=parse(patch)
    if(!files.length||files.every(file=>!file.blocks.length))return
    const out=document.createElement('div')
    out.className='patchView'
    const rendered=html(files,{outputFormat:layout,drawFileList:false,matching:'lines',
      maxLineLengthHighlight:2000,matchingMaxComparisons:2500,highlightBudget:150000,wrapLines:true})
    out.append(safeFragment(rendered,true))
    out.querySelectorAll('label').forEach(node=>node.remove())
    const labels:Record<string,string>={CHANGED:'修改',ADDED:'新增',DELETED:'删除',RENAMED:'改名'}
    for(const tag of out.querySelectorAll('.d2h-tag')){
      const name=tag.textContent?.trim()??''
      if(Object.hasOwn(labels,name))tag.textContent=t(labels[name])
    }
    if(!out.querySelector('tr'))return
    const markup=out.outerHTML
    lastDiff={patch,layout,markup}
    return markup
  }catch{return}
}
