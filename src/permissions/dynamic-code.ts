import {parse,type Node,type Expression,type Statement,type Pattern,type ModuleDeclaration} from 'acorn';
import {randomBytes} from 'node:crypto';
import {CapabilityDenied} from './denial.js';
import {execOptions} from './code-mode.js';
import {codeToolNames,type LiveTools} from './toolset.js';

// This program runs in the official CLI's isolated code-mode host. Do not
// evaluate model input in Node, or expose the CLI's real tools object to it.
// Regenerate syntax from data, with a separate namespace for local bindings.
const unsupported=():never=>{throw new CapabilityDenied('format','expression','arguments','functions.exec')};
const methods=new Set(('trim trimStart trimEnd startsWith endsWith split join slice substring substr includes indexOf lastIndexOf at '+
 'toLowerCase toUpperCase replace replaceAll match matchAll search test padStart padEnd repeat charAt charCodeAt '+
 'map flatMap flat filter reduce some every find findIndex findLast findLastIndex sort reverse concat push pop shift unshift entries keys values').split(' '));
const builtins=new Set(('JSON.parse JSON.stringify Object.entries Object.keys Object.values Object.fromEntries Object.hasOwn '+
 'Array.isArray Array.from Number.isFinite Number.isInteger Number.isSafeInteger Number.parseInt Math.floor Math.round Math.ceil Math.min Math.max Math.abs Promise.all').split(' '));
const globals=new Set(['text','image','String','Number','Boolean','parseInt','parseFloat']);
const quote=JSON.stringify;
function binding(name:string){
 if(!/^[\p{ID_Start}_$][\p{ID_Continue}$]*$/u.test(name)||globals.has(name)||
   ['tools','JSON','Object','Array','Number','Math','Promise','undefined','ALL_TOOLS',
    'globalThis','eval','Function','process','require','fetch','WebAssembly'].includes(name))unsupported();
 return 'v_'+name;
}
function key(n:Node){
 if(n.type==='Identifier')return (n as Extract<Expression,{type:'Identifier'}>).name;
 if(n.type==='Literal'){
  const value=(n as Extract<Expression,{type:'Literal'}>).value;
  if(typeof value==='string'||typeof value==='number')return String(value);
 }
 return unsupported();
}
function pattern(n:Pattern):string{
 if(n.type==='Identifier')return binding(n.name);
 if(n.type==='AssignmentPattern')return unsupported();
 if(n.type==='ArrayPattern')return '['+n.elements.map(p=>p?pattern(p):'').join(',')+']';
 if(n.type==='ObjectPattern')return '{'+n.properties.map(p=>{
  if(p.type!=='Property'||p.computed||p.method||p.kind!=='init')return unsupported();
  if(['__proto__','prototype','constructor'].includes(key(p.key)))return unsupported();
  return quote(key(p.key))+':'+pattern(p.value as Pattern);
 }).join(',')+'}';
 return unsupported();
}

class Compiler{
 readonly names=new Set<string>();
 constructor(private allowed:Set<string>){}
 expression=(n:Expression):string=>{
  const expr=this.expression;
  const args=(a:Extract<Expression,{type:'CallExpression'}>['arguments'])=>
   a.map(e=>e.type==='SpreadElement'?'...'+expr(e.argument):
    e.type==='Identifier'&&['Boolean','String','Number'].includes(e.name)?'(x=>'+e.name+'(x))':expr(e)).join(',');
  switch(n.type){
   case 'Literal':
    if(n.regex)return 'new RegExp('+quote(n.regex.pattern)+','+quote(n.regex.flags)+')';
    if(typeof n.value==='bigint'||typeof n.value==='number'&&!Number.isFinite(n.value))return unsupported();
    return quote(n.value);
   case 'Identifier':return n.name==='undefined'?'undefined':binding(n.name);
   case 'ChainExpression':return expr(n.expression);
   case 'TemplateLiteral':return '('+n.quasis.map((part,i)=>{
    if(part.value.cooked==null)return unsupported();
    return quote(part.value.cooked)+(i<n.expressions.length?'+String('+expr(n.expressions[i])+')':'');
   }).join('+')+')';
   case 'AwaitExpression':return '(await '+expr(n.argument)+')';
   case 'ArrayExpression':return '['+args(n.elements.map(x=>x??unsupported()))+']';
   case 'ObjectExpression':return '({'+n.properties.map(p=>{
    if(p.type==='SpreadElement')return '...'+expr(p.argument);
    if(p.method||p.kind!=='init')return unsupported();
    return '['+(p.computed?expr(p.key):quote(key(p.key)))+']:'+expr(p.value as Expression);
   }).join(',')+'})';
   case 'ConditionalExpression':return '('+expr(n.test)+'?'+expr(n.consequent)+':'+expr(n.alternate)+')';
   case 'LogicalExpression':case 'BinaryExpression':
    if(n.left.type==='PrivateIdentifier'||['instanceof','in'].includes(n.operator))return unsupported();
    return '('+expr(n.left)+' '+n.operator+' '+expr(n.right)+')';
   case 'UnaryExpression':
    if(n.operator==='delete')return unsupported();
    return '('+n.operator+' '+expr(n.argument)+')';
   case 'UpdateExpression':case 'AssignmentExpression':{
    const left=n.type==='UpdateExpression'?n.argument:n.left;
    if(left.type!=='Identifier')return unsupported();
    const id=binding(left.name);
    return '('+(n.type==='AssignmentExpression'?id+n.operator+expr(n.right):n.prefix?n.operator+id:id+n.operator)+')';
   }
   case 'MemberExpression':{
    if(n.object.type==='Super'||n.property.type==='PrivateIdentifier')return unsupported();
    if(!n.computed&&['constructor','prototype','__proto__'].includes(key(n.property)))return unsupported();
    return 'field('+expr(n.object)+','+(n.computed?expr(n.property):quote(key(n.property)))+','+!!n.optional+')';
   }
   case 'ArrowFunctionExpression':case 'FunctionExpression':{
    if(n.generator)return unsupported();
    const body=n.body.type==='BlockStatement'?this.block(n.body):'return '+expr(n.body)+';';
    return '('+(n.async?'async ':'')+'('+n.params.map(pattern).join(',')+')=>{tick();'+body+'})';
   }
   case 'CallExpression':{
    const fn=n.callee;
    if(fn.type==='Identifier'){
     const name=globals.has(fn.name)?fn.name:binding(fn.name);
     return name+'('+args(n.arguments)+')';
    }
    if(fn.type==='ArrowFunctionExpression'||fn.type==='FunctionExpression')return expr(fn)+'('+args(n.arguments)+')';
    if(fn.type!=='MemberExpression'||fn.object.type==='Super'||fn.computed)return unsupported();
    const method=key(fn.property);
    if(fn.object.type==='Identifier'){
     const root=fn.object.name;
     if(root==='tools'){
      if(method==='web__run')throw new CapabilityDenied('private_search','private_search','arguments','web_search');
      if(!this.allowed.has(method))throw new CapabilityDenied('unavailable','identity','mapping',method);
      if(n.arguments.length!==1||n.arguments[0].type==='SpreadElement')return unsupported();
      this.names.add(method);
      return 'step('+quote(method)+','+expr(n.arguments[0])+')';
     }
     const operation=root+'.'+method;
     if(builtins.has(operation))return operation+'('+args(n.arguments)+')';
    }
    if(!methods.has(method))return unsupported();
    return '('+expr(fn.object)+')'+(fn.optional?'?.':'.')+method+'('+args(n.arguments)+')';
   }
   default:return unsupported();
  }
 };
 block(n:Statement):string{
  return n.type==='BlockStatement'?n.body.map(this.statement).join(''):this.statement(n);
 }
 statement=(n:Statement|ModuleDeclaration):string=>{
  const expr=this.expression;
  const loop=(body:Statement)=>'{tick();'+this.block(body)+'}';
  switch(n.type){
   case 'EmptyStatement':return ';';
   case 'BlockStatement':return '{'+this.block(n)+'}';
   case 'ExpressionStatement':return expr(n.expression)+';\n';
   case 'VariableDeclaration':return (n.kind==='const'?'const':'let')+' '+n.declarations.map(d=>
    pattern(d.id)+(d.init?'='+expr(d.init):'')).join(',')+';\n';
   case 'IfStatement':return 'if('+expr(n.test)+'){'+this.block(n.consequent)+'}'+(n.alternate?'else{'+this.block(n.alternate)+'}':'');
   case 'ForOfStatement':
    if(n.await||n.left.type!=='VariableDeclaration'||n.left.declarations.length!==1)return unsupported();
    return 'for(const '+pattern(n.left.declarations[0].id)+' of '+expr(n.right)+')'+loop(n.body);
   case 'ForStatement':
    return 'for('+(n.init?.type==='VariableDeclaration'?this.statement(n.init):(n.init?expr(n.init):'')+';')+
     (n.test?expr(n.test):'')+';'+(n.update?expr(n.update):'')+')'+loop(n.body);
   case 'WhileStatement':return 'while('+expr(n.test)+')'+loop(n.body);
   case 'BreakStatement':case 'ContinueStatement':return n.type==='BreakStatement'?'break;':'continue;';
   case 'ReturnStatement':return 'return '+(n.argument?expr(n.argument):'')+';';
   case 'FunctionDeclaration':
    if(n.generator||!n.id)return unsupported();
    return (n.async?'async ':'')+'function '+binding(n.id.name)+'('+n.params.map(pattern).join(',')+'){tick();'+this.block(n.body)+'}';
   default:return unsupported();
  }
 };
}

export type Program={source:string,input:string,ticket:string,names:string[],version:number};
const compiled=new WeakMap<object,Program>();
export function dynamicProgram(item:{input?:string}){
 const p=compiled.get(item);
 return p&&item.input===p.input?p:undefined;
}
export function compileSteps<T extends {input:string}>(item:T,live:LiveTools){
 if(!live.dynamicSteps||!live.nativeExec||live.structured||live.available.run!=='allow'||live.choice.run!=='allow'||
   !live.ready||!live.installed||!live.connected||!live.declared.includes('run'))unsupported();
 const source=item.input,options=execOptions(source);
 if(typeof source!=='string'||Buffer.byteLength(source)>131072)unsupported();
 const compiler=new Compiler(new Set(codeToolNames(live,false)));
 let body:string;
 try{
  body=parse(source,{ecmaVersion:2022,sourceType:'module'}).body.map(compiler.statement).join('');
  if(!compiler.names.size)unsupported();
 }catch(e){if(e instanceof CapabilityDenied)throw e;return unsupported()}
 const ticket=randomBytes(16).toString('hex');
 // Resolve every request in the owner process before invoking any tool. Its
 // answer contains only the canonical local tool name and checked arguments.
 // Serializing calls also keeps Promise.all compatible with the one-use gate.
 const input=options+`// relay-steps-v1
let budget=100000,seq=0,tail=Promise.resolve();
function tick(){if(--budget<0)throw Error('Loop limit reached')}
function field(obj,key,opt){
 if(obj==null&&opt)return;
 key=String(key);
 if(['constructor','prototype','__proto__'].includes(key))throw Error('Data field required');
 return Object.hasOwn(obj,key)?obj[key]:undefined
}
function step(name,args){
 const request=JSON.stringify({ticket:"${ticket}",seq:++seq,name,args});
 if(seq>500)throw Error('Tool limit reached');
 return tail=tail.then(async()=>{
  const r=await tools.mcp__box__relay_step({request});
  if(r.isError)throw Error(r.content[0].text);
  const reply=JSON.parse(r.content[0].text);
  if(reply.error)throw Error(reply.error);
  return tools[reply.name](reply.args);
 });
}
`+body+'\nawait tail';
 const checked={...item,input};
 compiled.set(checked,{source,input,ticket,names:[...compiler.names],version:live.version});
 return checked;
}
