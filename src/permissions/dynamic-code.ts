// Only the exact program registered by the adapter can pass the output check.
// Copying the generated source string does not transfer its identity.
export type Program={source:string,input:string,ticket:string,names:string[],version:number};
const compiled=new WeakMap<object,Program>();
export function registerProgram<T extends {input:string}>(item:T,program:Program){
 compiled.set(item,program);
 return item;
}
export function dynamicProgram(item:{input?:string}){
 const p=compiled.get(item);
 return p&&item.input===p.input?p:undefined;
}
