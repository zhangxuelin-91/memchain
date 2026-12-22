import type { Health } from './types';
export async function api<T>(path:string, init?:RequestInit):Promise<T>{
  const r=await fetch(path,{headers:{'content-type':'application/json'},...init});
  if(!r.ok) throw new Error('请求失败 '+r.status);
  return r.json() as Promise<T>;
}
export const health=()=>api<Health>('/api/health');
