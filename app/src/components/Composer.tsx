// 输入区：目标条 + 回退/附件/权限上弹/优化开关/模型选择/语音/发送蓝圆钮。
// 对应单文件 .composer（L772）+ v37 权限往上弹 + v46/v49 优化开关·语音·蓝色圆钮。
import { useRef, useState } from 'react';
import {
  PERMISSION_DESC, PERMISSION_LABELS, slotModelName,
  type EffortLevel, type ModelOption, type PermissionMode,
} from '../lib/types';
import { useVoiceInput } from '../lib/voice';

export interface ComposerProps {
  goal?: string;
  permission: PermissionMode;
  promptOpt: boolean;
  models: ModelOption[];
  modelId: string | null;
  effort: EffortLevel;
  busy?: boolean;
  /** 返回 false = 未受理（离线/忙），输入框保留原文不清空 */
  onSend?: (text: string) => boolean | void;
  onRollback?: () => void;
  onAttach?: () => void;
  onPermissionChange?: (mode: PermissionMode) => void;
  onPromptOptChange?: (on: boolean) => void;
  onModelChange?: (id: string) => void;
  onEffortChange?: (effort: EffortLevel) => void;
  /** 语音识别状态/失败提示（识别本身在 Composer 内走 Web Speech） */
  onNotice?: (text: string) => void;
  onSetGoal?: () => void;
}

const MIC = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
    strokeLinecap="round" strokeLinejoin="round">
    <rect x="9" y="2.5" width="6" height="11" rx="3" />
    <path d="M5.5 11a6.5 6.5 0 0 0 13 0" /><path d="M12 17.5V21" /><path d="M8 21h8" />
  </svg>
);
const EFFORTS: { id: EffortLevel; label: string }[] = [
  { id: 'low', label: '低' }, { id: 'medium', label: '中' }, { id: 'high', label: '高' },
];

export default function Composer(p: ComposerProps) {
  const [text, setText] = useState('');
  const [menu, setMenu] = useState<'perm' | 'model' | null>(null);
  const [confirmFull, setConfirmFull] = useState(false);
  const permRef = useRef<HTMLButtonElement>(null);
  const modelName = p.models.find((m) => m.id === p.modelId)?.name
    ?? slotModelName(p.modelId);
  const voice = useVoiceInput({
    onText: (t) => setText((prev) => (prev.trim() ? `${prev.trim()}${t}` : t)),
    onNotice: (t) => p.onNotice?.(t),
  });

  const send = () => {
    const v = text.trim();
    if (!v || p.busy) return;
    if (p.onSend?.(v) !== false) setText('');
  };
  const pickPerm = (mode: PermissionMode) => {
    setMenu(null);
    // 完全权限先弹风险确认（自绘弹窗，不用浏览器原生 alert）
    if (mode === 'full' && p.permission !== 'full') setConfirmFull(true);
    else p.onPermissionChange?.(mode);
  };

  return (
    <div className="composer">
      <div className="goalbar" id="goalBar">
        <span>◎</span><span>{p.goal || '未设置目标'}</span>
        <button onClick={p.onSetGoal}>设定目标</button>
      </div>
      <div className="box">
        <textarea
          id="input" rows={2} value={text}
          placeholder="发消息给忆链… 输入 / 查看命令，@ 引用会话或文件"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault(); send();
            }
          }}
        />
        <div className="bar">
          <button id="rollbackBtn" type="button" onClick={p.onRollback}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
              strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M9 14 4 9l5-5" /><path d="M4 9h10a6 6 0 0 1 0 12h-3" />
            </svg>回退
          </button>
          <button className="chip-btn" id="attachBtn" onClick={p.onAttach}>＋ 附件</button>
          <button
            ref={permRef} className="chip-btn" id="permMenuBtn"
            onClick={() => setMenu(menu === 'perm' ? null : 'perm')}
          >{PERMISSION_LABELS[p.permission]}</button>
          <button
            className={`chip-btn${p.promptOpt ? ' on' : ''}`} id="optBtn" type="button"
            title={`提示词优化：${p.promptOpt ? '已开启，发送前自动提炼成明确需求' : '已关闭，原样发送'}（点按切换）`}
            onClick={() => p.onPromptOptChange?.(!p.promptOpt)}
          ><span className="opt-t">✨ 优化</span><span className="sw" /></button>
          <button
            className="model-btn" id="modelBtn"
            onClick={() => setMenu(menu === 'model' ? null : 'model')}
          >{modelName} ▾</button>
          <button
            id="voiceBtn" type="button" aria-label="语音输入"
            className={voice.recording ? 'rec' : ''}
            title={voice.recording
              ? '识别中…点按停止'
              : '语音输入：点击开始说话，再点停止，识别文字填入输入框'}
            onClick={voice.toggle}
          >{MIC}</button>
          <button
            id="sendBtn" aria-label="发送" className={p.busy ? 'busy' : ''} onClick={send}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4"
              strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 19V5" /><path d="M5 12l7-7 7 7" />
            </svg>
          </button>
        </div>
      </div>
      <div className="hint">模型由你导入，忆链只负责记忆结构与协同</div>

      {menu === 'perm' && (
        <div
          className="perm-menu"
          style={{
            left: Math.max(8, permRef.current?.getBoundingClientRect().left ?? 8),
            bottom: innerHeight - (permRef.current?.getBoundingClientRect().top ?? 0) + 8,
          }}
        >
          {(Object.keys(PERMISSION_LABELS) as PermissionMode[]).map((mode) => (
            <button
              key={mode} className={`dsh-row${p.permission === mode ? ' sel' : ''}`}
              onClick={() => pickPerm(mode)}
            >
              <span className="k">
                {PERMISSION_LABELS[mode].slice(0, -2)}
                <small>{PERMISSION_DESC[mode]}</small>
              </span>
              {p.permission === mode && <span style={{ marginLeft: 'auto', fontWeight: 700 }}>✓</span>}
            </button>
          ))}
        </div>
      )}

      {menu === 'model' && (
        <div className="model-pop">
          <div className="mp-list">
            {p.models.length === 0 && <div className="empty">未接入模型<br />在设置 → 模型中导入</div>}
            {p.models.map((m) => (
              <button
                key={m.id} className={`mp-item${m.id === p.modelId ? ' sel' : ''}`}
                onClick={() => { p.onModelChange?.(m.id); setMenu(null); }}
              >{m.provider ? `${m.provider} · ` : ''}{m.name}</button>
            ))}
          </div>
          <div className="mp-effort">
            <h5>推理强度</h5>
            {EFFORTS.map((e) => (
              <button
                key={e.id} className={e.id === p.effort ? 'sel' : ''}
                onClick={() => p.onEffortChange?.(e.id)}
              >{e.label}</button>
            ))}
          </div>
        </div>
      )}

      {confirmFull && (
        <div className="mc-dlg">
          <div className="mc-card">
            <h3>开启完全权限？Agent 将可读写任意文件、执行命令且不再逐项询问，误操作可能损坏或泄露数据。请确认你了解风险。</h3>
            <div className="mc-btns">
              <button className="mc-cancel" onClick={() => setConfirmFull(false)}>已取消，权限不变</button>
              <button
                className="mc-danger"
                onClick={() => { setConfirmFull(false); p.onPermissionChange?.('full'); }}
              >我了解风险，开启</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
