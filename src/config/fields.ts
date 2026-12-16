import {z} from 'zod';

export const effortSchema=z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/).refine(v=>!/^sk-/i.test(v));
export const modelSchema=z.string().regex(/^[A-Za-z0-9][A-Za-z0-9.:/_-]{0,95}$/);
export const assistantId=z.string().regex(/^[\p{L}\p{N}_-]{1,64}$/u).default('default');
export const projectId=z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
