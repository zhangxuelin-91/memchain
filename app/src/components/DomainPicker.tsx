// 领域选择：首次进入引导（多选）+ 设置→通用里改选共用。
// 黑白线性风，无彩色图标；选满 2 个后其余禁用，点已选取消。
import { useState } from 'react';
import { useEscape } from '../lib/ui';
import { DOMAINS, MAX_DOMAINS, ROLES } from '../lib/domains';

export function DomainGrid(p: {
  value: string[];
  onChange: (ids: string[]) => void;
}) {
  const toggle = (id: string) => {
    if (p.value.includes(id)) p.onChange(p.value.filter((x) => x !== id));
    else if (p.value.length < MAX_DOMAINS) p.onChange([...p.value, id]);
  };
  return (
    <div className="domain-grid" role="group" aria-label="选择使用领域">
      {DOMAINS.map((d) => {
        const on = p.value.includes(d.id);
        const full = !on && p.value.length >= MAX_DOMAINS;
        return (
          <button
            key={d.id}
            type="button"
            className={`domain-card${on ? ' on' : ''}`}
            aria-pressed={on}
            disabled={full}
            title={full ? '最多多选，先取消一个已选领域' : d.desc}
            onClick={() => toggle(d.id)}
          >
            <span className="domain-name">
              {d.name}
              {on && <span className="domain-check" aria-hidden>✓</span>}
            </span>
            <span className="domain-desc">{d.desc}</span>
          </button>
        );
      })}
    </div>
  );
}

/** 首次进入引导弹窗：多选领域（也可跳过，之后在设置里改） */
export default function DomainOnboarding(p: {
  onDone: (ids: string[]) => void;
}) {
  const [picked, setPicked] = useState<string[]>([]);
  useEscape(() => p.onDone([])); // Esc = 先跳过，不挡路
  return (
    <div className="mask show domain-mask" role="dialog" aria-modal="true"
      aria-label="选择使用领域">
      <div className="modal domain-modal">
        <h2>你主要用 AI 做什么？</h2>
        <p className="domain-sub">
          忆链主做推理：多选领域，知识库会进入推理链——拆解、
          按行业方法推导、多智能体商讨验证、记错本纠错，弥补单模型的短板。之后随时能在设置 → 通用里改。
        </p>
        <DomainGrid value={picked} onChange={setPicked} />
        <div className="domain-actions">
          <button type="button" className="btn btn-line"
            onClick={() => p.onDone([])}>
            先跳过
          </button>
          <button type="button" className="btn btn-black"
            disabled={picked.length === 0}
            title={picked.length === 0 ? '先选至少 1 个领域' : undefined}
            onClick={() => p.onDone(picked)}>
            开始使用{picked.length ? `（已选 ${picked.length}）` : ''}
          </button>
        </div>
      </div>
    </div>
  );
}

export function RoleGrid(p:{value:string|null;onChange:(id:string)=>void}){
  return <div className="role-grid" role="group" aria-label="选择角色">
    {ROLES.map(r=><button key={r.id} type="button" aria-pressed={p.value===r.id}
      className={`role-card${p.value===r.id?' on':''}`} onClick={()=>p.onChange(r.id)}>
      <span className="role-name">{r.name}{p.value===r.id?' ✓':''}</span>
      <span className="role-desc">{r.desc}</span></button>)}
  </div>;
}
/** 第一界面：全屏选兴趣爱好（领域）+ 角色，专用知识库随之启用 */
export function FirstRun(p:{onDone:(ids:string[],role:string|null)=>void}){
  const [picked,setPicked]=useState<string[]>([]);
  const [role,setRole]=useState<string|null>(null);
  const pickRole=(id:string)=>{setRole(id);const r=ROLES.find(x=>x.id===id);if(r&&r.domains.length)setPicked([...r.domains]);};
  return <div className="first-run" role="dialog" aria-modal="true" aria-label="选择兴趣与角色">
    <div className="first-run-in">
      <h1>你对什么感兴趣？</h1>
      <p className="fr-sub">多选兴趣方向，再挑一个角色。忆链会启用对应的专用知识库进入推理链，知识库可实时更新；之后随时能在设置 → 通用里改。</p>
      <div className="fr-step">第一步 · 兴趣爱好（多选）</div>
      <DomainGrid value={picked} onChange={setPicked}/>
      <div className="fr-step">第二步 · 选一个角色</div>
      <RoleGrid value={role} onChange={pickRole}/>
      <div className="fr-actions">
        <button type="button" className="btn btn-line" onClick={()=>p.onDone([],null)}>先跳过</button>
        <button type="button" className="btn btn-black" disabled={!picked.length&&!role}
          onClick={()=>p.onDone(picked,role)}>开始使用{picked.length?`（已选 ${picked.length}）`:''}</button>
      </div>
    </div></div>;
}
