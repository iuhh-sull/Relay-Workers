// Read-only workbench preview. No download, apply or recovery identifiers.
export type ChangeRow={
 file:string
 status:'added'|'modified'|'deleted'
 before:number
 after:number
 skipped?:'large'|'binary'|'private'|'budget'
}
export type ChangePreview={at:number,count:number,files:ChangeRow[],patch?:string,incomplete?:boolean}
