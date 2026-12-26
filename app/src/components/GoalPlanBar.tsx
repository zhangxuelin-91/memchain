// 目标任务分布条（仿 DSH）：只有非常复杂、多阶段的需求才拆分布，
// 简单任务不出现。手动设的简单目标只显示目标本身、不拆任务；
// 旧版给简单任务落库的自动目标直接隐藏。点开展开任务分布，逐个勾选，
// 最后一项是完成最终目标；进度与展开状态按对话存本机。
import { useEffect, useMemo, useState } from 'react';
import {
  decomposeGoal, findComplexDemand, goalMatchesDemand, shouldShowGoalPlan,
} from '../lib/goalPlan';
import { IconChevronD, IconChevronR, IconScope } from './icons';

const DONE_KEY = 'memchain-goal-tasks-done';
const OPEN_KEY = 'memchain-goal-plan-open';
const REMOVED_KEY = 'memchain-goal-tasks-removed';

function loadMap(key: string): Record<string, unknown> {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? '{}') as unknown;
    return v && typeof v === 'object' ? v as Record<string, unknown> : {};
  } catch { return {}; }
}
function saveMap(key: string, map: Record<string, unknown>) {
  try { localStorage.setItem(key, JSON.stringify(map)); } catch { /* 存不了不挡 */ }
}

export default function GoalPlanBar({ sessionId, goal, goalAuto, userTexts, onSetGoal, onClearGoal, onDispatch }: {
  sessionId?: string | null;
  goal?: string;
  goalAuto?: boolean;
  /** 本对话用户消息（判断是否非常复杂的需求、按需求拆任务） */
  userTexts: string[];
  onSetGoal?: () => void;
  /** 移除目标（连同任务分布一起删，0.5.4 Avery） */
  onClearGoal?: () => void;
  onDispatch?: (task: string) => void;
}) {
  const demand = useMemo(() => findComplexDemand(userTexts), [userTexts]);
  // goalAuto 只看本机手动名单，重装后手动目标会被误判自动；
  // 目标不是从用户消息派生的，按手动目标对待（简单目标只显示本身）
  const effectiveAuto = !!goalAuto && !!goal
    && userTexts.some((t) => goalMatchesDemand(goal, t));
  // 非常复杂才拆分布；简单自动目标（旧版落库的 1+1 之类）不出现
  const show = shouldShowGoalPlan(goal ?? '', effectiveAuto, userTexts);
  const tasks = useMemo(
    () => (show ? decomposeGoal(goal ?? '', demand) : []),
    [show, goal, demand],
  );
  const storeKey = `${sessionId ?? 'none'}|${goal ?? ''}`;
  const [open, setOpen] = useState(false);
  const [done, setDone] = useState<string[]>([]);
  const [removed, setRemoved] = useState<string[]>([]);
  useEffect(() => {
    const openMap = loadMap(OPEN_KEY);
    setOpen(openMap[storeKey] === true);
    const doneMap = loadMap(DONE_KEY);
    const v = doneMap[storeKey];
    setDone(Array.isArray(v) ? v.map(String) : []);
    const rv = loadMap(REMOVED_KEY)[storeKey];
    setRemoved(Array.isArray(rv) ? rv.map(String) : []);
  }, [storeKey]);

  if (!show || !tasks.length) {
    // 手动设的简单目标：只显示目标本身，不强行拆任务分布
    if (goal && !effectiveAuto) {
      return (
        <div className="goalbar has-goal" id="goalBar">
          <span className="ic-inline">{IconScope}</span>
          <span>最终目标：<b>{goal}</b></span>
          <button type="button" onClick={onSetGoal}>修改目标</button>
          {onClearGoal && (
            <button type="button" title="移除这个目标" onClick={onClearGoal}>移除</button>
          )}
        </div>
      );
    }
    return null;
  }
  const visibleTasks = tasks.filter((x) => !removed.includes(x.id));
  // 进度只数可见任务：已移除的勾选不能让进度超过分母（3/2）
  const doneCount = visibleTasks.filter((t) => done.includes(t.id)).length;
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

  const removeTask = (id: string) => {
    const next = [...removed, id];
    setRemoved(next);
    const map = loadMap(REMOVED_KEY);
    map[storeKey] = next;
    saveMap(REMOVED_KEY, map);
  };
  const restoreRemoved = () => {
    // 全部移除后要有回头路，不必删整个目标才能恢复任务
    setRemoved([]);
    const map = loadMap(REMOVED_KEY);
    delete map[storeKey];
    saveMap(REMOVED_KEY, map);
  };
  const clearAll = () => {
    for (const key of [DONE_KEY, OPEN_KEY, REMOVED_KEY]) {
      const map = loadMap(key);
      delete map[storeKey];
      saveMap(key, map);
    }
    setDone([]); setRemoved([]); setOpen(false);
    onClearGoal?.();
  };

  return (
    <div className="goalplan" id="goalBar">
      <button
        type="button" className="goalplan-head" onClick={toggleOpen}
        aria-expanded={open}
        title={effectiveAuto
          ? '按你的需求拆的任务分布，点开逐个推进；最后一项完成最终目标'
          : '手动设定的目标，已拆成任务分布，点开逐个推进'}
      >
        <span className="ic-inline">{IconScope}</span>
        <span className="goalplan-goal">
          最终目标：{goal}{effectiveAuto ? '（自动）' : ''}
        </span>
        <span className="goalplan-progress">
          {doneCount}/{visibleTasks.length} 个任务
        </span>
        <span className="ic-inline">{open ? IconChevronD : IconChevronR}</span>
      </button>
      <button type="button" className="goalplan-edit" onClick={onSetGoal}>
        修改目标
      </button>
      {removed.length > 0 && (
        <button type="button" className="goalplan-edit" title="把移除的任务恢复回来"
          onClick={restoreRemoved}>恢复任务</button>
      )}
      {onClearGoal && (
        <button type="button" className="goalplan-edit" title="删除目标和全部任务"
          onClick={clearAll}>全部删除</button>
      )}
      {open && (
        <ol className="goalplan-tasks">
          {visibleTasks.map((t, i) => {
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
                <button type="button" className="chip-btn goalplan-run"
                  title="移除这个任务" onClick={() => removeTask(t.id)}>移除</button>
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
