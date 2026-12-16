// Only the dedicated offline bundle defines this constant. Runtime environment
// variables, profiles and task data cannot change an installed server's mode.
declare const RELAY_REHEARSAL:boolean;
export const rehearsal=typeof RELAY_REHEARSAL!=='undefined'&&RELAY_REHEARSAL;
export const serverFile=rehearsal?'demo.mjs':'server.mjs';
