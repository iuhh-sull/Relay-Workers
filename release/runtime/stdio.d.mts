import type {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
export function resilientStdio(maxBytes?:number,input?:NodeJS.ReadableStream,output?:NodeJS.WritableStream):StdioServerTransport;
