export interface Message { role:'user'|'assistant'; text:string; meta?:string }
export interface MemoryNode { id:string; title:string; body:string; kind:string;
  tags:string[]; keys:string[]; score:number; layer:string; parent:string|null; created:number }
export interface Session { id:string; title:string; parent:string|null; pinned:boolean;
  archived:boolean; created:number; updated:number; goal:string;
  messages:Message[]; nodes:MemoryNode[] }
export interface Health { ok:boolean; version:string; core:boolean }
