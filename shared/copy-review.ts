// These lines exist only in a local, authenticated, no-store response.
export type ReviewLine={line:number,text:string,spans:[number,number][]}
export type ReviewFile={file:string,reason:string,lines:ReviewLine[],unavailable?:boolean}
export type CopyReview={proof:string,expires:number,items:ReviewFile[],minimum?:number}
export type ReviewChoice=Pick<CopyReview,'proof'|'expires'>&{include:number[],unavailable:number[]}
