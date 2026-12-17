import type {RecordJob} from '../state.js';
import type {profileFor} from './instruction-profile.js';

// Rendering an already frozen selection is independent of the local registry.
export function profileText(r:RecordJob){
 const p=r.context?.instructionProfile as ReturnType<typeof profileFor>;
 if(!p)return [];
 return [p.agents?'AGENTS.md\n'+p.agents:'',p.skills.length?'Available skills: '+p.skills.map(s=>s.id).join(', '):''].filter(Boolean);
}
