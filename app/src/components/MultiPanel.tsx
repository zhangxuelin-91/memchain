// 多智能体协同：最多 3 个模型（主 + 两副），只选模型与商讨时长，
// 协作方式按任务自动（sidecar /api/multi 编排）。开启后输入框发送
// 走多智能体：副智能体商讨/分方向，主智能体汇总结论。
// 商讨按情况进行、不按轮数：到设定时长或各方收敛提前停。
import { useAppStore } from '../store/useAppStore';
import McSelect from './McSelect';
import { IconBot, IconCheck, IconClock } from './icons';
import {
  isDegraded, loadChains, loadLaneStates,
} from '../lib/freeModels';

const ROLES = ['主智能体', '副智能体 1', '副智能体 2'];
const ROLE_DESC = [
  '拆解任务、领一份并行执行、合并校验',
  '领一份子任务并行执行（带工具真干活）',
  '领一份子任务并行执行（带工具真干活）',
];
const MODES = [
  { v: 'auto', label: '自动', desc: '默认分工并行执行；任务里明确说商讨/讨论才商讨' },
  { v: 'execute', label: '分工执行', desc: '主拆解后三智能体并行带工具执行，主合并校验' },
  { v: 'discuss', label: '商讨', desc: '副商讨挑刺、主裁决（按商讨时长）' },
] as const;

export default function MultiPanel() {
  const s = useAppStore();
  const multi = s.multi;
  const setSlot = (i: number, slot: string) => {
    if (i === 0) {
      // 主智能体与对话主模型一致，不可在此单独切换
      s.showNotice(s.modelId
        ? `主智能体模型与对话主模型一致（${s.modelId}），不可单独切换；要换主模型先切对话模型`
        : '还没选对话主模型：先在输入框下方选模型，主智能体自动跟随');
      return;
    }
    // 0.4.78 Avery：每模型一智能体，模型可重复选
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
        ? `${ROLES[i]}已换模型，下一次发送按新配置协同`
        : `${ROLES[i]}模型已选好，开启协同后生效`);
    } else {
      s.showNotice(`${ROLES[i]}模型已清空，这个智能体不再参与协同`);
    }
  };
  const toggle = () => {
    if (!multi.enabled && !s.modelId) {
      s.showNotice('先选对话主模型（主智能体自动跟随），再开启多智能体协同');
      return;
    }
    s.setMulti({ ...multi, enabled: !multi.enabled });
    s.showNotice(!multi.enabled
      ? '多智能体协同已启用：发送将走主拆解、三路并行执行、主合并'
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
        最多 3 个模型协同：主智能体拆解任务，主+副三路并行带工具
        执行各自子任务，主合并校验交付；明确商讨时才走商讨挑刺。
        开启后从输入框发送即走多智能体。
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
            <span className="multi-agent-desc">
              {i === 0
                ? '与对话主模型一致，不可单独切换（切对话模型自动跟随）'
                : ROLE_DESC[i]}</span>
            {multi.slots[i] && (
              <span className="multi-agent-ok ic-inline">{IconCheck} 已配置</span>
            )}
          </label>
          {(() => {
            const primary = i === 0 ? s.modelId : multi.slots[i] || null;
            const chain = loadChains().multi[i];
            const st = loadLaneStates().multi[i];
            const onSub = primary && st?.active && st.active !== primary;
            return (
              <p className="mp-intro" style={{ margin: '4px 0 0' }}>
                {chain.length
                  ? `替补链：${chain.join(' → ')}`
                  : '替补链未配（设置 → 模型里配，掉线自动切换）'}
                {onSub
                  ? ` · 替补中${isDegraded(primary, st.active) ? '·降级' : ''}：${st.active}`
                  : ''}
              </p>
            );
          })()}
          <McSelect
            aria-label={`${role}模型`}
            value={i === 0 ? (s.modelId ?? '') : multi.slots[i]}
            disabled={s.models.length === 0 || i === 0}
            onChange={(v) => setSlot(i, v)}
            options={[
              { value: '', label: i === 0 ? '未选（必填）' : '未选（可不配）' },
              ...s.models.map((m) => ({
                value: m.id,
                label: `${m.provider ? `${m.provider} · ` : ''}${m.name}`,
              })),
              ...(multi.slots[i] && !s.models.some((m) => m.id === multi.slots[i])
                ? [{ value: multi.slots[i], label: `${multi.slots[i]}（提供商已删除，重新选）` }]
                : []),
            ]}
          />
        </div>
      ))}
      <div className="mp-field">
        <label>协作方式</label>
        <div className="multi-presets" role="radiogroup" aria-label="协作方式">
          {MODES.map((m) => (
            <button key={m.v} type="button" role="radio"
              aria-checked={(multi.mode ?? 'auto') === m.v}
              className={`chip-btn${(multi.mode ?? 'auto') === m.v ? ' sel' : ''}`}
              onClick={() => {
                s.setMulti({ ...multi, mode: m.v });
                s.showNotice(`协作方式已设为「${m.label}」：${m.desc}`);
              }}>{m.label}</button>
          ))}
        </div>
        <p className="mp-intro" style={{ marginTop: 6 }}>
          {MODES.find((m) => m.v === (multi.mode ?? 'auto'))?.desc}
        </p>
      </div>
      <div className="mp-field">
        <label style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
          <span>商讨时长（仅商讨方式）</span>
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
      <div className="mp-field">
        <label>Hint 人工提示（可选，每行一条）</label>
        <textarea
          aria-label="Hint 人工提示"
          rows={2}
          placeholder="如：先看 /admin 接口；flag 在附件第二层"
          value={multi.hint ?? ''}
          onChange={(e) => s.setMulti({ ...multi, hint: e.target.value })}
          style={{ width: '100%', resize: 'vertical' }}
        />
        <p className="mp-intro" style={{ marginTop: 6 }}>
          发送时入黑板，首轮全体智能体可见并必须吸收；留空不注入。
        </p>
      </div>
      <div className="mp-field">
        <label style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
          <span>输出 token 预算熔断</span>
          <span>{(multi.tokenBudgetWan ?? 150) === 0
            ? '不限' : `${multi.tokenBudgetWan ?? 150} 万 token`}</span>
        </label>
        <input
          type="range" min={0} max={500} step={10}
          aria-label="输出 token 预算（万）"
          value={multi.tokenBudgetWan ?? 150}
          style={{
            padding: 0, border: 'none', background: 'transparent',
            accentColor: 'var(--ink)', cursor: 'pointer',
          }}
          onChange={(e) => s.setMulti(
            { ...multi, tokenBudgetWan: Number(e.target.value) })}
        />
        <p className="mp-intro" style={{ marginTop: 6 }}>
          各路输出累计触顶即停全部路、用已有黑板交付，防弱模型无限增殖烧钱；0 为不限。
        </p>
      </div>
      <p className="mp-intro">
        效率路由默认开：简单题单路直解（多路不提速只烧 token，
        默认不开），中等题三路分工（墙钟约 1/3），难题才全路
        并行投机探索、证据弱的路自动剪枝、命中目标其余路早停。
        预计收益随题面难度在发送时明示。
      </p>
      <p className="mp-intro">
        只配主智能体时直接完成任务；配了副智能体才分工并行。
        防幻觉、收敛等机制后台默认开启，不用手动管。
        配置保存在本机，改完即时生效。
      </p>
    </div>
  );
}
