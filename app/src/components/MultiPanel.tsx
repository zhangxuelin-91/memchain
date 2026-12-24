// 多智能体协同：最多 3 个模型（主 + 两副），只选模型与商讨时长，
// 协作方式按任务自动（sidecar /api/multi 编排）。开启后输入框发送
// 走多智能体：副智能体商讨/分方向，主智能体汇总结论。
// 商讨按情况进行、不按轮数：到设定时长或各方收敛提前停。
import { useAppStore } from '../store/useAppStore';
import McSelect from './McSelect';
import { IconBot, IconCheck, IconClock } from './icons';

const ROLES = ['主智能体', '副智能体 1', '副智能体 2'];
const ROLE_DESC = [
  '拆解任务、裁决分歧、汇总最终结论',
  '提出方案，尽量具体可执行',
  '挑刺反驳，指出漏洞并给修正',
];

export default function MultiPanel() {
  const s = useAppStore();
  const multi = s.multi;
  const dupSlot = multi.slots.find(
    (x, i) => x && multi.slots.indexOf(x) !== i);
  const setSlot = (i: number, slot: string) => {
    // 重复模型拦截：同一模型配多个智能体只会重复花钱商讨
    if (slot && multi.slots.some((x, j) => j !== i && x === slot)) {
      s.showNotice('这个模型已经配给另一个智能体了，换一个不同的模型');
      return;
    }
    const slots = [...multi.slots] as typeof multi.slots;
    slots[i] = slot;
    if (i === 0 && !slot && multi.enabled) {
      s.setMulti({ ...multi, slots, enabled: false });
      s.showNotice('主智能体模型已清空，多智能体协同已自动关闭');
      return;
    }
    s.setMulti({ ...multi, slots });
    if (slot) {
      s.showNotice(multi.enabled
        ? `${ROLES[i]}已换模型，下一次发送按新配置商讨`
        : `${ROLES[i]}模型已选好，开启协同后生效`);
    } else {
      s.showNotice(`${ROLES[i]}模型已清空，这个智能体不再参与商讨`);
    }
  };
  const toggle = () => {
    if (!multi.enabled && !multi.slots[0]) {
      s.showNotice('先给主智能体选一个模型，再开启多智能体协同');
      return;
    }
    if (!multi.enabled && dupSlot) {
      s.showNotice('有智能体配了重复模型，先改成不同的模型再开启');
      return;
    }
    s.setMulti({ ...multi, enabled: !multi.enabled });
    s.showNotice(!multi.enabled
      ? '多智能体协同已启用：发送消息将走主+副商讨'
      : '多智能体协同已关闭：恢复单模型对话');
  };

  const configured = multi.slots.filter(Boolean).length;
  return (
    <div className="multi-panel">
      <div className="multi-flow" aria-hidden="true">
        <span className="multi-node main">{IconBot}</span>
        <span className="multi-link" />
        <span className="multi-node">{IconBot}</span>
        <span className="multi-link" />
        <span className="multi-node">{IconBot}</span>
      </div>
      <p className="mp-intro multi-intro">
        最多 3 个模型协同：副智能体商讨或分方向推理，主智能体汇总结论，
        协作方式按任务自动。开启后从输入框发送即走多智能体。
      </p>
      <div className="multi-summary">
        <span>{multi.enabled ? '协同已开启' : '协同未开启'}</span>
        <span>已配置 {configured}/3 个智能体</span>
        <span className="ic-inline">{IconClock} 商讨 {multi.durationMin} 分钟</span>
      </div>
      <div className="set-row">
        <div className="info">
          <b>多智能体协同</b>
          <p>{multi.enabled ? '已开启，发送走多智能体编排' : '已关闭，单模型对话'}</p>
        </div>
        <button
          role="switch" aria-checked={multi.enabled}
          className={`switch${multi.enabled ? ' on' : ''}`}
          aria-label="多智能体协同开关" onClick={toggle}
        />
      </div>
      {s.models.length === 0 && (
        <div className="empty"><div className="ring-lg" />
          还没有已添加的模型<br />
          先到设置 → 模型添加提供商，这里才能给各智能体选模型
          <div style={{ marginTop: 12 }}>
            <button
              className="btn-line"
              onClick={() => {
                s.setPanel(null);
                s.setSettingsSection('models');
                s.setSettingsOpen(true);
              }}
            >去添加模型</button>
          </div>
        </div>
      )}
      {ROLES.map((role, i) => (
        <div className={`mp-field multi-agent${i === 0 ? ' main' : ''}`
          + `${multi.slots[i] ? ' configured' : ''}`}
          key={role} style={{ animationDelay: `${0.05 + i * 0.06}s` }}>
          <label>
            <span className="multi-agent-badge">{i === 0 ? '主' : `副 ${i}`}</span>
            <span className="multi-agent-name">{role}</span>
            <span className="multi-agent-desc">{ROLE_DESC[i]}</span>
            {multi.slots[i] && (
              <span className="multi-agent-ok ic-inline">{IconCheck} 已配置</span>
            )}
          </label>
          <McSelect
            aria-label={`${role}模型`}
            value={multi.slots[i]} disabled={s.models.length === 0}
            onChange={(v) => setSlot(i, v)}
            options={[
              { value: '', label: i === 0 ? '未选（必填）' : '未选（可不配）' },
              ...s.models.map((m) => {
                const taken = multi.slots.some((x, j) => j !== i && x === m.id);
                return {
                  value: m.id, disabled: taken,
                  label: `${m.provider ? `${m.provider} · ` : ''}${m.name}`
                    + (taken ? '（已配给其他智能体）' : ''),
                };
              }),
              ...(multi.slots[i] && !s.models.some((m) => m.id === multi.slots[i])
                ? [{ value: multi.slots[i], label: `${multi.slots[i]}（提供商已删除，重新选）` }]
                : []),
            ]}
          />
        </div>
      ))}
      <div className="mp-field">
        <label style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
          <span>商讨时长</span>
          <span>{multi.durationMin} 分钟</span>
        </label>
        <input
          type="range" min={1} max={120} step={1}
          aria-label="商讨时长（分钟）"
          value={multi.durationMin}
          style={{
            padding: 0, border: 'none', background: 'transparent',
            accentColor: 'var(--ink)', cursor: 'pointer',
          }}
          onChange={(e) => {
            const n = Number(e.target.value);
            s.setMulti({ ...multi, durationMin: n });
          }}
          onPointerUp={() => s.showNotice(multi.enabled
            ? `商讨时长已设为 ${multi.durationMin} 分钟，下一次发送生效`
            : `商讨时长已设为 ${multi.durationMin} 分钟，开启协同后按这个时长商讨`)}
        />
        <div className="multi-presets">
          {[5, 15, 30, 60].map((m) => (
            <button key={m} type="button"
              className={`chip-btn${multi.durationMin === m ? ' sel' : ''}`}
              onClick={() => {
                s.setMulti({ ...multi, durationMin: m });
                s.showNotice(`商讨时长已设为 ${m} 分钟`);
              }}>{m} 分钟{m === 30 ? '（默认）' : ''}</button>
          ))}
        </div>
        <p className="mp-intro" style={{ marginTop: 6 }}>
          商讨按情况进行，不按轮数：到设定时长，或各方收敛
          （无新增分歧）就提前停，主智能体汇总结论。
        </p>
      </div>
      {dupSlot && (
        <div className="form-err" role="alert">
          有智能体配了重复模型（{dupSlot}），改成不同的模型后才能开启协同。
        </div>
      )}
      <p className="mp-intro">
        只配主智能体时直接完成任务；配了副智能体才商讨。
        防幻觉、收敛等机制后台默认开启，不用手动管。
        配置保存在本机，改完即时生效。
      </p>
    </div>
  );
}
