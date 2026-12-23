// 领域选择：首次进入引导（选 2 个）+ 设置→通用里改选共用。
// 黑白线性风，无彩色图标；选满 2 个后其余禁用，点已选取消。
import { useState } from 'react';
import { DOMAINS, MAX_DOMAINS } from '../lib/domains';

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
            title={full ? '最多选 2 个，先取消一个已选领域' : d.desc}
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

/** 首次进入引导弹窗：选 2 个领域（也可跳过，之后在设置里改） */
export default function DomainOnboarding(p: {
  onDone: (ids: string[]) => void;
}) {
  const [picked, setPicked] = useState<string[]>([]);
  return (
    <div className="mask show domain-mask" role="dialog" aria-modal="true"
      aria-label="选择使用领域">
      <div className="modal domain-modal">
        <h2>你主要用 AI 做什么？</h2>
        <p className="domain-sub">
          忆链主做推理：选 2 个领域，知识库会进入推理链——拆解、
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
            就这两个，开始使用{picked.length ? `（${picked.length}/2）` : ''}
          </button>
        </div>
      </div>
    </div>
  );
}
