// 目标任务分布条（仿 DSH）：只有项目型需求/手动目标才出现，
// 普通对话没有最终目标条。点开展开任务分布，逐个勾选，
// 最后一项是完成最终目标；进度与展开状态按对话存本机。
import { useEffect, useMemo, useState } from 'react';
import { decomposeGoal, findProjectDemand } from '../lib/goalPlan';
import { IconChevronD, IconChevronR, IconScope } from './icons';

const DONE_KEY = 'memchain-goal-tasks-done';
const OPEN_KEY = 'memchain-goal-plan-open';

function loadMap(key: string): Record<string, unknown> {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? '{}') as unknown;
    return v && typeof v === 'object' ? v as Record<string, unknown> : {};
  } catch { return {}; }
}
function saveMap(key: string, map: Record<string, unknown>) {
  try { localStorage.setItem(key, JSON.stringify(map)); } catch { /* 存不了不挡 */ }
}

export default function GoalPlanBar({ sessionId, goal, goalAuto, userTexts, onSetGoal, onDispatch }: {
  sessionId?: string | null;
  goal?: string;
  goalAuto?: boolean;
  /** 本对话用户消息（判断是否项目型需求、按需求拆任务） */
  userTexts: string[];
  onSetGoal?: () => void;
  onDispatch?: (task: string) => void;
}) {
  const demand = useMemo(() => findProjectDemand(userTexts), [userTexts]);
  // 没目标、或目标不是项目型需求派生的普通问答：不出现目标条
  const show = !!goal && (!goalAuto || !!demand);
  const tasks = useMemo(
    () => (show ? decomposeGoal(goal ?? '', demand) : []),
    [show, goal, demand],
  );
  const storeKey = `${sessionId ?? 'none'}|${goal ?? ''}`;
  const [open, setOpen] = useState(false);
  const [done, setDone] = useState<string[]>([]);
  useEffect(() => {
    const openMap = loadMap(OPEN_KEY);
    setOpen(openMap[storeKey] === true);
    const doneMap = loadMap(DONE_KEY);
    const v = doneMap[storeKey];
    setDone(Array.isArray(v) ? v.map(String) : []);
  }, [storeKey]);

  if (!show || !tasks.length) return null;
  const doneCount = tasks.filter((t) => done.includes(t.id)).length;
  const toggleOpen = () => {
    const next = !open;
    setOpen(next);
    const map = loadMap(OPEN_KEY);
    map[storeKey] = next;
    saveMap(OPEN_KEY, map);
  };
  const toggleTask = (id: string) => {
    const next = done.includes(id)
      ? done.filter((x) => x !== id) : [...done, id];
    setDone(next);
    const map = loadMap(DONE_KEY);
    map[storeKey] = next;
    // 只留最近 200 个对话的目标进度，防 localStorage 无限涨
    const keys = Object.keys(map);
    if (keys.length > 200) for (const k of keys.slice(0, keys.length - 200)) delete map[k];
    saveMap(DONE_KEY, map);
  };

  return (
    <div className="goalplan" id="goalBar">
      <button
        type="button" className="goalplan-head" onClick={toggleOpen}
        aria-expanded={open}
        title={goalAuto
          ? '按你的需求拆的任务分布，点开逐个推进；最后一项完成最终目标'
          : '手动设定的目标，已拆成任务分布，点开逐个推进'}
      >
        <span className="ic-inline">{IconScope}</span>
        <span className="goalplan-goal">
          最终目标：{goal}{goalAuto ? '（自动）' : ''}
        </span>
        <span className="goalplan-progress">
          {doneCount}/{tasks.length} 个任务
        </span>
        <span className="ic-inline">{open ? IconChevronD : IconChevronR}</span>
      </button>
      <button type="button" className="goalplan-edit" onClick={onSetGoal}>
        修改目标
      </button>
      {open && (
        <ol className="goalplan-tasks">
          {tasks.map((t, i) => {
            const isDone = done.includes(t.id);
            return (
              <li key={t.id} className={`${isDone ? 'done' : ''}${t.final ? ' final' : ''}`}>
                <label>
                  <input
                    type="checkbox" checked={isDone}
                    onChange={() => toggleTask(t.id)}
                    aria-label={`任务 ${i + 1}：${t.title}`}
                  />
                  <span className="goalplan-task-main">
                    <b>{i + 1}. {t.title}</b>
                    <small>{t.detail}</small>
                  </span>
                </label>
                {!isDone && onDispatch && (
                  <button type="button" className="chip-btn goalplan-run"
                    title="把这个任务派给 Agent 执行"
                    onClick={() => onDispatch(`请执行任务流第 ${i + 1} 步：${t.title}。${t.detail}（最终目标：${goal}）`)}>执行</button>
                )}
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}
