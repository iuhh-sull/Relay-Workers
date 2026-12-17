import {parse,type Node,type CallExpression,type Expression,type Statement,type ModuleDeclaration} from 'acorn';
import {CapabilityDenied} from './denial.js';

function invalid():never{throw new CapabilityDenied('format')}

// Regenerate the official transport options, never copy a source comment
// (or user code on the same line) into the checked program.
export function execOptions(input:unknown){
 const line=typeof input==='string'&&/^[ \t]*\/\/ @exec:[ \t]*([^\r\n]*)/.exec(input);
 if(!line)return '';
 let options;
 try{options=JSON.parse(line[1])}catch{invalid()}
 if(!options||typeof options!=='object'||Array.isArray(options)||
    Object.keys(options).some(k=>!['yield_time_ms','max_output_tokens'].includes(k)||
      !Number.isSafeInteger(options[k])||options[k]<0))invalid();
 return '// @exec: '+JSON.stringify(options)+'\n';
}

export function waitArguments(args:any){
 if(!args||typeof args!=='object'||Array.isArray(args)||
    typeof args.cell_id!=='string'||!/^[-\w.]{1,256}$/.test(args.cell_id)||
    Object.keys(args).some(k=>k!=='cell_id'&&(k==='terminate'?typeof args[k]!=='boolean':
     !['yield_time_ms','max_tokens'].includes(k)||!Number.isSafeInteger(args[k])||args[k]<0)))
  throw new CapabilityDenied('format','format','arguments','functions.wait','function_call');
 return JSON.stringify(args);
}

type Call={name:string,args:Record<string,unknown>};
const result=Symbol('tool result');
type Scope=Map<string,unknown>;
const primitive=(v:unknown)=>v===null||['string','number','boolean'].includes(typeof v);

// No model-supplied JavaScript is executed. Resolve only literal data and
// immutable local bindings, then let the adapter recheck and emit each call.
// Bound expansion as well as input size so repeated references cannot create
// an unbounded string or tree from a short program.
class Plan{
 readonly calls:Call[]=[];
 private remaining=16*1024*1024;
 private steps=100000;
 private charge(size:number){
  if((this.remaining-=size)<0)invalid();
 }
 private data(node:Node,scope:Scope,depth=0):unknown{
  if(depth>64||--this.steps<0)invalid();
  const child=(value:Node)=>this.data(value,scope,depth+1);
  const n=node as Expression;
  switch(n.type){
   case 'Identifier':{
    const value=scope.get(n.name);
    if(value===undefined||value===result)invalid();
    this.charge(JSON.stringify(value).length);
    return value
   }
   case 'Literal':
    if(primitive(n.value)&&(typeof n.value!=='number'||Number.isFinite(n.value)))return n.value;
    break;
   case 'TemplateLiteral':{
    let value='';
    for(const [i,q] of n.quasis.entries()){
     if(q.value.cooked===null)invalid();
     value+=q.value.cooked;
     if(i<n.expressions.length){
      const part=child(n.expressions[i]);
      if(!primitive(part))invalid();
      value+=String(part);
     }
    }
    this.charge(value.length);
    return value
   }
   case 'BinaryExpression':{
    if(n.operator!=='+')invalid();
    const left=child(n.left),right=child(n.right);
    if(!primitive(left)||!primitive(right)||typeof left!=='string'&&typeof right!=='string')invalid();
    const value=String(left)+String(right);
    this.charge(value.length);
    return value
   }
   case 'UnaryExpression':{
    if(n.operator==='-'&&n.argument.type==='Literal'&&typeof n.argument.value==='number'&&Number.isFinite(n.argument.value))return -n.argument.value;
    break
   }
   case 'ArrayExpression':return n.elements.map(x=>child(x??invalid()));
   case 'ObjectExpression':{
    const fields:Record<string,unknown>=Object.create(null);
    for(const field of n.properties){
     if(field.type!=='Property'||field.computed||field.method||field.kind!=='init')invalid();
     const key=field.key.type==='Identifier'?field.key.name:field.key.type==='Literal'?field.key.value:null;
     if(typeof key!=='string'||key==='__proto__'||Object.hasOwn(fields,key))invalid();
     fields[key]=child(field.value);
    }
    return fields;
   }
  }
  invalid()
 }
 private add(n:Expression,scope:Scope,readOnly=false){
  if(n.type!=='CallExpression'||n.optional||this.calls.length>=500)invalid();
  const {callee,arguments:args}=n;
  if(callee.type!=='MemberExpression'||callee.optional||callee.computed||
     callee.object.type!=='Identifier'||callee.object.name!=='tools'||callee.property.type!=='Identifier'||args.length!==1)invalid();
  const name=callee.property.name;
  if(!name.startsWith('mcp__box__')&&!['web__run','exec_command','write_stdin','apply_patch'].includes(name))throw new CapabilityDenied('unavailable','identity','mapping',name);
  if(readOnly&&name!=='mcp__box__list_files'&&name!=='mcp__box__read_file')invalid();
  const value=this.data(args[0],scope);
  const arg=name==='apply_patch'&&typeof value==='string'?{patch:value}:value;
  if(!arg||typeof arg!=='object'||Array.isArray(arg))invalid();
  this.charge(JSON.stringify(arg).length);
  this.calls.push({name,args:arg as Record<string,unknown>})
 }
 private tool(n:Expression,scope:Scope){
  if(n.type!=='AwaitExpression')invalid();
  const call=n.argument;
  // Normalize a literal group of reads to the same ordered receipts as
  // sequential reads. Never reinterpret a parallel group of writes or runs.
  if(call.type==='CallExpression'&&!call.optional&&call.callee.type==='MemberExpression'&&
     !call.callee.computed&&!call.callee.optional&&call.callee.object.type==='Identifier'&&
     call.callee.object.name==='Promise'&&call.callee.property.type==='Identifier'&&call.callee.property.name==='all'){
   const arg=call.arguments[0];
   if(call.arguments.length!==1||arg.type!=='ArrayExpression'||!arg.elements.length)invalid();
   for(const read of arg.elements){
    if(!read||read.type!=='CallExpression')invalid();
    this.add(read,scope,true);
   }
  }else this.add(call,scope);
  return result
 }
 private binding(node:Node,scope:Scope){
  if(node.type!=='Identifier')invalid();
  const {name}=node as Extract<Expression,{type:'Identifier'}>;
  if(['tools','text','Promise'].includes(name)||scope.has(name))invalid();
  return name
 }
 statement(s:Statement|ModuleDeclaration,scope:Scope,inLoop=false):void{
  if(--this.steps<0)invalid();
  if(s.type==='EmptyStatement')return;
  if(s.type==='VariableDeclaration'&&s.kind==='const'){
   for(const {id,init} of s.declarations){
    if(!init)invalid();
    const name=this.binding(id,scope);
    scope.set(name,init.type==='AwaitExpression'?this.tool(init,scope):this.data(init,scope));
   }
   return;
  }
  if(s.type==='ForOfStatement'&&!inLoop&&!s.await){
   const d=s.left;
   if(d.type!=='VariableDeclaration'||d.kind!=='const'||d.declarations.length!==1)invalid();
   const name=this.binding(d.declarations[0].id,scope);
   const values=this.data(s.right,scope);
   if(!Array.isArray(values)||!values.length||values.length>500)invalid();
   for(const value of values){
    const child=new Map(scope).set(name,value);
    const before=this.calls.length;
    for(const row of s.body.type==='BlockStatement'?s.body.body:[s.body])this.statement(row,child,true);
    if(this.calls.length===before)invalid();
   }
   return
  }
  if(s.type!=='ExpressionStatement')invalid();
  const expr=s.expression;
  if(print(expr)){
   const arg=expr.arguments[0];
   if(arg.type==='Identifier'&&scope.get(arg.name)===result)return;
   // A common Codex idiom prints just the output field. Keep the complete
   // receipt (including session_id) when emitting the checked call.
   if(arg.type==='MemberExpression'&&!arg.computed&&!arg.optional&&arg.property.type==='Identifier'&&
      ['output','session_id','exit_code'].includes(arg.property.name)){
    if(arg.object.type==='Identifier'&&scope.get(arg.object.name)===result)return;
    if(arg.object.type==='AwaitExpression'){this.tool(arg.object,scope);return}
   }
   if(arg.type==='SpreadElement')invalid();
   this.tool(arg,scope);
  }else this.tool(expr,scope);
 }
}
function print(n:Expression):n is CallExpression{
 return n.type==='CallExpression'&&!n.optional&&n.callee.type==='Identifier'&&n.callee.name==='text'&&n.arguments.length===1
}
export function codeModeCalls(input:unknown){
 if(typeof input!=='string'||!input.trim())invalid();
 try{
  const program=parse(input,{ecmaVersion:2022,sourceType:'module'});
  const plan=new Plan(),scope:Scope=new Map();
  for(const s of program.body)plan.statement(s,scope);
  if(!plan.calls.length)invalid();
  return plan.calls;
 }catch(e){
  if(e instanceof CapabilityDenied)throw e;
  invalid()
 }
}
