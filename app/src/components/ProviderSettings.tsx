// 设置 → 模型：只显示已添加提供商卡片 + 紧凑添加条（第三方|自定义）
// + 添加/编辑表单卡。目录提供商从内置目录选、自定义填 ID+API 地址；
// 密钥只送 sidecar 凭据文件（界面只见尾号）；填密钥自动拉取模型、
// 也可手动测试连接/拉取，勾选后保存。失败原样报 sidecar 的 hint。
import { useEffect, useRef, useState } from 'react';
import * as api from '../lib/api';
import { scrubVerbatimText } from '../lib/paths';
import { CATALOG_BASE, CATALOG_IDS, slotModelName, type Provider } from '../lib/types';
import { useAppStore } from '../store/useAppStore';
import { errText, useDirtyGuard, useEscape } from '../lib/ui';
import {
  CATEGORY_LABEL, FREE_PRESETS, MAX_SUBSTITUTES, defaultPickedModels,
  extractApiKey, healthScore, isDegraded, loadChains, loadHealth,
  loadLaneStates, saveChains,
  type FailoverChains, type FreeProviderPreset,
} from '../lib/freeModels';
import McSelect from './McSelect';
import EmbeddingSettings from './EmbeddingSettings';

const splitModels = (v: string) =>
  [...new Set(v.split(/[,，\n]/).map((x) => x.trim()).filter(Boolean))];

interface FormState {
  mode: 'catalog' | 'custom';
  /** 编辑已有提供商的 id；null = 新增 */
  editingId: string | null;
  pick: string;
  customId: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  modelsText: string;
  fetched: string[] | null;
  /** 免费预设：拉取后只勾免费模型 */
  freeOnly?: boolean;
  /** 免费预设的官方 key 申请页（表单里给链接，不用自己搜） */
  signupUrl?: string;
}

const blankForm = (mode: 'catalog' | 'custom'): FormState => ({
  mode, editingId: null, pick: 'deepseek', customId: '', name: '',
  baseUrl: '', apiKey: '', modelsText: '', fetched: null,
});

/**
 * 草稿签名：只算用户真输入的字段。mode/pick 只是切换选择、
 * 没打字，单独改了不算未保存输入，免得点一下页签关设置就被拦。
 * 自动拉取填进 modelsText 算未保存（勾选结果还没落库）。
 */
const formSig = (f: FormState) => JSON.stringify([
  f.editingId, f.customId, f.name, f.baseUrl, f.apiKey, f.modelsText,
]);

const idOf = (f: FormState) =>
  f.editingId ?? (f.mode === 'custom' ? f.customId.trim() : f.pick);
/** 拉取/测试的完整表单签名：请求在途时任一字段被改，旧结果作废，
 *  不许覆盖新编辑（id/mode/地址/密钥/模型文本/名称全算） */
const reqSig = (f: FormState) => JSON.stringify([
  idOf(f), f.mode, f.editingId, f.pick, f.customId, f.name,
  f.baseUrl, f.apiKey, f.modelsText,
]);
/** 连接签名：只算决定拉取目标的字段，变化时值得自动重拉 */
const connSig = (f: FormState) => JSON.stringify([
  idOf(f), f.mode, f.baseUrl, f.apiKey,
]);

export default function ProviderSettings() {
  const s = useAppStore();
  const [form, setForm] = useState<FormState | null>(null);
  const [showKey, setShowKey] = useState(false);
  const [busy, setBusy] = useState<'save' | 'fetch' | 'test' | 'delete' | null>(null);
  const [conn, setConn] = useState<{ text: string; bad?: boolean } | null>(null);
  // 模型替补链：单聊 + 多智能体每路（主/副1/副2）各一条，
  // 替补按顺序尝试；主选掉线自动切、恢复冷却+试探后换回。
  const [chains, setChains] = useState<FailoverChains>(loadChains);
  const updateChain = (lane: 'chat' | 0 | 1 | 2, next: string[]) => {
    const all: FailoverChains = lane === 'chat'
      ? { ...chains, chat: next }
      : { ...chains, multi: chains.multi.map((c, i) =>
          i === lane ? next : c) as FailoverChains['multi'] };
    setChains(all); saveChains(all);
  };
  const lastSig = useRef('');
  // 同步防重复 + 请求序号：busy state 异步双击能进两次；
  // 拉取/测试在途时切换表单，旧结果不能套到新表单上。
  // claim 带令牌：取消表单可立即释放占用（不等请求回来），
  // 旧请求 finally 拿旧令牌释放不会误放新请求的占用。
  const busyRef = useRef(false);
  const busySeq = useRef(0);
  const reqSeq = useRef(0);
  const formKeyRef = useRef('');
  const claimBusy = () => {
    if (busyRef.current) return 0;
    busyRef.current = true;
    return ++busySeq.current;
  };
  const releaseBusy = (tok?: number) => {
    if (tok !== undefined && tok !== busySeq.current) return;
    busyRef.current = false;
    setBusy(null);
  };
  const [deleteId, setDeleteId] = useState<string | null>(null);
  // 引导式一键配置：点免费预设 → 打开官网领 key 页 → 用户复制 key
  // 回到软件后检测剪贴板自动填入并测试连接。只在等待期间读剪贴板，
  // 不自动注册、不绕验证码。baseline 是开始引导时剪贴板里已有的
  // key（旧的不能当新复制的填进来）；读不到 baseline 时只认
  // 窗口重新聚焦后读到的内容。
  const [guide, setGuide] = useState<{
    preset: FreeProviderPreset;
    phase: 'waiting' | 'filled' | 'timeout';
  } | null>(null);
  const guideBaseline = useRef<string | null>(null);
  const guideFocusSeen = useRef(false);
  const guideWarned = useRef(false);
  const testRef = useRef<() => Promise<void>>(async () => {});
  // 取消表单的二次确认：有未保存输入时第一下只提醒，不直接丢草稿
  const [cancelArmed, setCancelArmed] = useState(false);
  const formRef = useRef<HTMLDivElement>(null);
  // 最新表单快照：异步结果回来时与请求时签名比对
  const formStateRef = useRef<FormState | null>(null);
  formStateRef.current = form;
  const formOpenRef = useRef(false);
  // 表单开在已添加卡片列表下方：提供商多时点「编辑/添加」
  // 表单在可视区外，看起来像点了没反应。打开时滚到表单
  // 并聚焦第一个可填字段（只在 null→表单 时，不抢编辑中焦点）
  useEffect(() => {
    const open = !!form;
    if (open && !formOpenRef.current) {
      requestAnimationFrame(() => {
        const el = formRef.current;
        if (!el) return;
        el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        el.querySelector<HTMLElement>(
          'input:not([disabled]), select:not([disabled])')?.focus();
      });
    }
    formOpenRef.current = open;
  }, [form]);
  useEscape(() => setDeleteId(null),
    { enabled: !!deleteId && busy === null, capture: true });
  const [error, setError] = useState<string | null>(null);

  const offline = s.conn !== 'online';
  const set = (patch: Partial<FormState>) => {
    setCancelArmed(false);
    setForm((f) => (f ? { ...f, ...patch } : f));
  };

  // 打开表单时的输入基线：与当前签名不同 = 有未保存输入，
  // 关闭设置前由守卫注册表拦下确认；保存成功表单关闭即清 dirty
  const formBaseline = useRef('');
  const openForm = (mode: 'catalog' | 'custom') => {
    lastSig.current = '';
    setCancelArmed(false);
    setError(null);
    setConn(null);
    setShowKey(false);
    const f = blankForm(mode);
    formBaseline.current = formSig(f);
    setForm(f);
  };

  const openPreset = (preset: FreeProviderPreset) => {
    if (preset.status === 'retired') {
      s.showNotice(`${preset.name}：${preset.quotaNote}。${preset.keyNote}`);
      return;
    }
    const existing = s.providers.find((p) => p.id === preset.id
      || (preset.aliases ?? []).includes(p.id));
    if (existing) {
      openEdit(existing, { freeOnly: preset.freeOnly, signupUrl: preset.signupUrl });
      return;
    }
    lastSig.current = '';
    setCancelArmed(false); setError(null); setConn(null); setShowKey(false);
    const inCatalog = (CATALOG_IDS as readonly string[]).includes(preset.id);
    const f: FormState = {
      mode: inCatalog ? 'catalog' : 'custom', editingId: null,
      pick: inCatalog ? preset.id : 'deepseek',
      customId: inCatalog ? '' : preset.id,
      name: preset.name, baseUrl: preset.baseUrl, apiKey: '',
      modelsText: '', fetched: null, freeOnly: preset.freeOnly,
      signupUrl: preset.signupUrl,
    };
    formBaseline.current = formSig(f);
    setForm(f);
    setConn({ text: `${preset.quotaNote}。${preset.keyNote}；填 key 后自动拉取${preset.freeOnly ? '并只勾免费模型' : ''}。` });
  };

  const readClipboardKey = async (presetId?: string): Promise<string | null> => {
    try {
      const text = await navigator.clipboard?.readText();
      return text ? extractApiKey(text, presetId) : null;
    } catch {
      return null;
    }
  };

  // 一键配置：打开官网领 key 页 + 开始等剪贴板。
  // 登录、验证码、创建 key 都在官网由用户自己完成，软件不代操作。
  const startGuide = (preset: FreeProviderPreset) => {
    openPreset(preset);
    if (preset.status === 'retired') return;
    guideBaseline.current = null;
    guideFocusSeen.current = false;
    guideWarned.current = false;
    setGuide({ preset, phase: 'waiting' });
    window.open(preset.signupUrl, '_blank', 'noopener');
    setConn({
      text: `已打开${preset.name}官网：在网页登录并创建 API key，点复制，`
        + '然后切回忆链——软件会自动从剪贴板填入并测试连接拉模型。'
        + '只在等待期间检测剪贴板里像 key 的文本，不上传。',
    });
    // 记下开始时剪贴板里已有的 key，免得把旧复制当新 key 填进来
    void readClipboardKey(preset.id).then((k) => { guideBaseline.current = k; });
  };

  const fillKeyAndTest = (key: string) => {
    setGuide((g) => (g ? { ...g, phase: 'filled' } : g));
    set({ apiKey: key });
    setConn({ text: '已从剪贴板填入 key，正在测试连接并拉取模型…' });
    // 等表单状态落定再测，testRef 拿的是最新表单闭包
    setTimeout(() => void testRef.current(), 120);
  };

  // 手动兜底：剪贴板自动检测被系统拦时，点按钮读一次（忽略 baseline）
  const fillFromClipboard = async () => {
    const presetId = guide?.preset.id
      ?? FREE_PRESETS.find((x) => x.signupUrl === form?.signupUrl)?.id;
    const key = await readClipboardKey(presetId);
    if (!key) {
      setConn({
        text: '剪贴板里没认出 key：先在官网复制 key 再点这里，'
          + '或直接点进密钥框按 Ctrl+V 粘贴（粘贴后也会自动拉取）。',
        bad: true,
      });
      return;
    }
    if (key === form?.apiKey.trim()) {
      setConn({ text: '剪贴板里的 key 和已填的一样，正在重新测试…' });
      void testRef.current();
      return;
    }
    fillKeyAndTest(key);
  };

  const openEdit = (p: Provider, keep?: Partial<FormState>) => {
    lastSig.current = '';
    setCancelArmed(false);
    setError(null);
    setConn(null);
    setShowKey(false);
    const f: FormState = {
      mode: p.custom ? 'custom' : 'catalog',
      editingId: p.id,
      pick: (CATALOG_IDS as readonly string[]).includes(p.id) ? p.id : 'deepseek',
      customId: p.id,
      name: keep?.name || (p.name === p.id ? '' : p.name),
      // 从「重复添加」转编辑时保留已填的地址/密钥/模型，不白填一遍
      baseUrl: keep?.baseUrl || p.baseUrl,
      apiKey: keep?.apiKey ?? '',
      modelsText: keep?.modelsText?.trim() ? keep.modelsText : p.models.join(', '),
      fetched: keep?.fetched ?? null,
      // 从免费预设/重复添加转编辑时保留「只勾免费」意图，
      // 否则编辑 OpenRouter 再拉取会把付费模型也勾上
      freeOnly: keep?.freeOnly,
      signupUrl: keep?.signupUrl
        ?? FREE_PRESETS.find((x) => x.id === p.id
          || (x.aliases ?? []).includes(p.id))?.signupUrl,
    };
    // 转编辑带过来的已填内容仍是未保存输入：基线按已存配置算，
    // 带过来的地址/密钥/模型与已存不同就照样算 dirty
    formBaseline.current = formSig({
      ...f,
      name: p.name === p.id ? '' : p.name,
      baseUrl: p.baseUrl, apiKey: '', modelsText: p.models.join(', '),
    });
    setForm(f);
  };

  // 取消永远可点：请求在途也不把用户锁在表单里。在途结果靠序号作废，
  // 保存若已发出仍会落库并以通知如实告知，不会关掉之后新开的表单。
  const closeForm = () => {
    setGuide(null);
    lastSig.current = '';
    setCancelArmed(false);
    reqSeq.current++;
    releaseBusy();
    setForm(null);
    setConn(null);
    setError(null);
    setShowKey(false);
  };

  // 未保存输入守卫：表单开着且输入偏离打开时基线 = dirty，
  // 关闭设置先确认；放弃关闭 = 关表单清草稿。保存成功后
  // form 置空，dirty 自动清掉。
  useDirtyGuard(
    'provider-form', '模型提供商表单',
    () => !!form && formSig(form) !== formBaseline.current,
    closeForm,
  );

  const formId = form
    ? form.editingId ?? (form.mode === 'custom' ? form.customId.trim() : form.pick)
    : '';
  formKeyRef.current = form
    ? `${form.editingId ?? ''}|${form.mode}|${formId}` : '';
  const knownBase = CATALOG_BASE[formId.toLowerCase()];
  const editing = form?.editingId
    ? s.providers.find((p) => p.id === form.editingId) : undefined;
  const duplicate = form && !form.editingId && formId
    ? s.providers.find((p) => p.id === formId) : undefined;

  // 自定义缺 ID/地址时请求根本组不出来，本地即时提示，不发注定失败的请求；
  // 自动拉取时用户可能还没填完，静默跳过不刷红字。
  const formGap = (): string | null => {
    if (!form) return null;
    const base = form.baseUrl.trim();
    if (base && !/^https?:\/\/[^\s/]+/.test(base)) {
      return 'API 地址格式不对：填完整的 http(s) 地址，如 https://api.example.com/v1';
    }
    if (form.mode === 'custom' && !formId)
      return '先填提供商 ID，再测试连接或拉取模型。';
    // 目录提供商也不是都有内置地址（Cloudflare 要带 Account ID 的地址）：
    // 没地址时本地先拦，不发注定失败的请求、更不拿 key 去试错地址
    if (!base && !knownBase && !editing?.baseUrl)
      return '先填 API 地址，再测试连接或拉取模型（该提供商没有内置地址，如 Cloudflare 需填带 Account ID 的完整地址）。';
    return null;
  };

  const doFetch = async (auto = false) => {
    if (!form) return;
    const gap = formGap();
    if (gap) { if (!auto) setConn({ text: gap, bad: true }); return; }
    const tok = claimBusy();
    if (!tok) return;
    const sig = `${formId}|${form.baseUrl}|${form.apiKey}`;
    if (auto && sig === lastSig.current) { releaseBusy(tok); return; }
    const seq = ++reqSeq.current;
    const key = formKeyRef.current;
    const sigAtReq = reqSig(form);
    const connAtReq = connSig(form);
    // 表单签名变了（在途时改了任何字段）= 旧结果作废，不覆盖新编辑
    const stale = () => seq !== reqSeq.current
      || !formStateRef.current
      || reqSig(formStateRef.current) !== sigAtReq;
    const sigChanged = () => !!formStateRef.current
      && reqSig(formStateRef.current) !== sigAtReq;
    const connChanged = () => !!formStateRef.current
      && connSig(formStateRef.current) !== connAtReq;
    setBusy('fetch');
    setConn({ text: auto ? '检测到密钥，正在自动拉取模型…' : '正在拉取模型…' });
    try {
      const models = await api.fetchModels({
        // 表单填了地址/密钥就按表单试拉；都没填且在编辑已有提供商，
        // 用已存配置拉（密钥在 sidecar 凭据文件里，界面拿不到也不需要）
        baseUrl: form.baseUrl.trim() || undefined,
        apiKey: form.apiKey.trim() || undefined,
        // 始终带 providerId：目录地址/已存密钥由 sidecar 解析，
        // 表单填了地址/密钥则优先用表单值试
        providerId: formId || undefined,
      });
      if (stale()) {
        // 同一张表单里改的：明说作废；已切走/关表单则静默（conn 归新表单）
        if (sigChanged() && key === formKeyRef.current) {
          setConn({ text: '表单已改动，刚才拉取的结果已作废（没覆盖你的新编辑），确认无误后重新拉取', bad: true });
        }
        return;
      }
      if (!models.length) {
        setConn({ text: '连通了但对方没返回任何模型，检查 API 地址是不是 OpenAI 兼容接口。', bad: true });
        return;
      }
      lastSig.current = sig;
      const cur = new Set(splitModels(form.modelsText));
      // 拉回几十上百个时不全勾选（逐个取消太反人类）：保留已选，
      // 用户勾需要的或点全选；少量时全勾选省一步
      const merged = defaultPickedModels(
        form.freeOnly ? { freeOnly: true } as FreeProviderPreset : null,
        models, [...cur]);
      set({ fetched: models, modelsText: merged.join(', ') });
      setConn({ text: form.freeOnly
        ? (merged.length
          ? `已拉取 ${models.length} 个模型，只勾了 ${merged.length} 个免费模型（付费的没勾，不会误扣费）`
          : `已拉取 ${models.length} 个模型，但没有免费模型可勾（付费模型未自动勾选）；确认要付费使用再手动勾选`)
        : models.length <= 10
          ? `${auto ? '已自动拉取' : '已拉取'} ${models.length} 个模型，取消勾选不需要的再保存`
          : `已拉取 ${models.length} 个模型，勾选要用的再保存（也可点全选）`,
        bad: !!form.freeOnly && merged.length === 0 });
    } catch (e) {
      if (stale()) {
        if (sigChanged() && key === formKeyRef.current) {
          setConn({ text: '表单已改动，刚才拉取的结果已作废（没覆盖你的新编辑），确认无误后重新拉取', bad: true });
        }
        return;
      }
      lastSig.current = '';
      // 只在状态行报一次，不再叠一份表单错误框
      setConn({ text: `拉取模型失败：${errText(e)}`, bad: true });
    } finally {
      const retryAuto = connChanged()
        && (formStateRef.current?.apiKey.trim().length ?? 0) >= 8;
      releaseBusy(tok);
      // 在途时改了密钥/地址/id：自动拉取那次被 busy 挡掉了，
      // 释放后按新表单补拉一次，不让用户干等没结果
      if (retryAuto) {
        setTimeout(() => void fetchRef.current(true), 50);
      }
    }
  };

  const doTest = async () => {
    if (!form) return;
    const gap = formGap();
    if (gap) { setConn({ text: gap, bad: true }); return; }
    const tok = claimBusy();
    if (!tok) return;
    const seq = ++reqSeq.current;
    const key = formKeyRef.current;
    const sigAtReq = reqSig(form);
    const stale = () => seq !== reqSeq.current
      || !formStateRef.current
      || reqSig(formStateRef.current) !== sigAtReq;
    const sigChanged = () => !!formStateRef.current
      && reqSig(formStateRef.current) !== sigAtReq;
    setBusy('test');
    setConn({ text: '正在测试连接（真发请求验密钥和地址）…' });
    try {
      const r = await api.testProvider({
        baseUrl: form.baseUrl.trim() || undefined,
        apiKey: form.apiKey.trim() || undefined,
        providerId: formId || undefined,
      });
      if (stale()) {
        if (sigChanged() && key === formKeyRef.current) {
          setConn({ text: '表单已改动，刚才测试的结果已作废（没覆盖你的新编辑），确认无误后重新测试', bad: true });
        }
        return;
      }
      lastSig.current = `${formId}|${form.baseUrl}|${form.apiKey}`;
      const cur = new Set(splitModels(form.modelsText));
      const merged = defaultPickedModels(
        form.freeOnly ? { freeOnly: true } as FreeProviderPreset : null,
        r.models, [...cur]);
      set({ fetched: r.models, modelsText: merged.join(', ') });
      setConn({
        text: r.hint + (form.freeOnly && !merged.length
          ? '；但没有免费模型可勾（付费模型未自动勾选）' : ''),
        bad: !!form.freeOnly && !merged.length,
      });
      s.showNotice(r.hint);
    } catch (e) {
      if (!stale()) setConn({ text: errText(e), bad: true });
      else if (sigChanged() && key === formKeyRef.current) {
        setConn({ text: '表单已改动，刚才测试的结果已作废（没覆盖你的新编辑），确认无误后重新测试', bad: true });
      }
    } finally {
      releaseBusy(tok);
    }
  };

  testRef.current = doTest;

  // 引导等待：轮询 + 窗口聚焦时读剪贴板，认出新复制的 key 就填入测试。
  // 5 分钟没等到就停（不无限读剪贴板），界面留手动按钮兜底。
  useEffect(() => {
    if (!guide || guide.phase !== 'waiting') return;
    const preset = guide.preset;
    let stopped = false;
    const check = async () => {
      if (stopped) return;
      let text: string | undefined;
      try {
        text = await navigator.clipboard?.readText();
      } catch {
        if (!guideWarned.current) {
          guideWarned.current = true;
          setConn({
            text: '系统没让软件读剪贴板：在官网复制 key 后切回来点'
              + '「从剪贴板填入」，或点进密钥框按 Ctrl+V 粘贴。',
            bad: true,
          });
        }
        return;
      }
      const key = text ? extractApiKey(text, preset.id) : null;
      if (!key || stopped) return;
      // 开始引导前就在剪贴板里的旧 key 不算；baseline 读不到时
      // 只认用户切回来（窗口聚焦）之后读到的，防误填
      if (guideBaseline.current === null && !guideFocusSeen.current) return;
      if (key === guideBaseline.current) return;
      if (key === formStateRef.current?.apiKey.trim()) return;
      stopped = true;
      fillKeyAndTest(key);
    };
    const onFocus = () => { guideFocusSeen.current = true; void check(); };
    window.addEventListener('focus', onFocus);
    const iv = setInterval(() => void check(), 1500);
    const to = setTimeout(() => {
      setGuide((g) => (g && g.phase === 'waiting' ? { ...g, phase: 'timeout' } : g));
      setConn({
        text: '等了 5 分钟还没检测到复制的 key，已停止检测。'
          + '复制好后点「从剪贴板填入」，或直接粘贴到密钥框。',
        bad: true,
      });
    }, 5 * 60_000);
    return () => {
      stopped = true;
      window.removeEventListener('focus', onFocus);
      clearInterval(iv);
      clearTimeout(to);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [guide?.preset.id, guide?.phase]);

  // 填密钥/地址停顿 0.9 秒自动拉取（第三方目录地址由 sidecar 内置解析，
  // 自定义需地址已填）；签名防重复，失败不记签名可改完再拉
  const fetchRef = useRef(doFetch);
  fetchRef.current = doFetch;
  const autoKey = form?.apiKey ?? '';
  const autoBase = form?.baseUrl ?? '';
  const autoPick = form ? formId : '';
  useEffect(() => {
    if (!form || autoKey.trim().length < 8) return;
    if (!autoBase.trim() && !CATALOG_BASE[autoPick.toLowerCase()]
      && !s.providers.find((p) => p.id === form.editingId)?.baseUrl) return;
    const t = setTimeout(() => void fetchRef.current(true), 900);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoKey, autoBase, autoPick]);

  const toggleFetched = (m: string) => {
    if (!form) return;
    const cur = splitModels(form.modelsText);
    set({
      modelsText: (cur.includes(m) ? cur.filter((x) => x !== m) : [...cur, m]).join(', '),
    });
  };

  const setAllFetched = (on: boolean) => {
    if (!form?.fetched) return;
    const cur = splitModels(form.modelsText);
    set({
      modelsText: (on
        ? [...new Set([...cur, ...form.fetched])]
        : cur.filter((x) => !form.fetched!.includes(x))).join(', '),
    });
  };

  const doSave = async () => {
    if (!form) return;
    const id = formId;
    if (form.mode === 'custom' && !form.editingId
      && !/^[a-z0-9][a-z0-9-]*$/.test(id)) {
      setError('提供商 ID 只能小写字母、数字、连字符，且以字母或数字开头。');
      return;
    }
    if (duplicate) {
      setError(`提供商 ${id} 已经添加过了，点上方卡片「编辑」修改，不要重复添加覆盖。`);
      return;
    }
    const models = splitModels(form.modelsText);
    if (!models.length) {
      setError('至少填一个模型 ID，或点「拉取模型列表」勾选。');
      return;
    }
    const gap = formGap();
    if (gap) { setError(gap); return; }
    if (!form.baseUrl.trim() && !knownBase && !editing?.baseUrl) {
      setError(`提供商 ${id} 没有内置 API 地址，必须填 API 地址才能对话。`);
      return;
    }
    const tok = claimBusy();
    if (!tok) return;
    const key = formKeyRef.current;
    setBusy('save');
    setError(null);
    let saved: Awaited<ReturnType<typeof api.saveProvider>>;
    try {
      saved = await api.saveProvider({
        id,
        name: form.name.trim() || id,
        baseUrl: form.baseUrl.trim(),
        models,
        apiKey: form.apiKey.trim(),
        custom: form.mode === 'custom',
      });
    } catch (e) {
      if (formKeyRef.current === key) setError(`保存失败：${errText(e)}`);
      else s.showNotice(`保存失败：${errText(e)}`);
      releaseBusy(tok);
      return;
    }
    // 写已成功：刷新列表失败不许报「保存失败」，分开如实提示
    let refreshErr = '';
    const prevModel = s.modelId;
    try { await s.refreshProviders(); } catch (e) { refreshErr = errText(e); }
    // 保存后自动选好模型，免得关设置发消息才发现未接入；
    // 编辑把当前模型取消勾选时明确提示，不静默变未选
    let modelNote = '';
    if (!refreshErr) {
      const now = useAppStore.getState();
      if (!now.modelId && models.length) {
        now.setModel(`${id} / ${models[0]}`);
        modelNote = prevModel
          ? `；之前选的模型不在列表里了，已自动改选 ${models[0]}`
          : `；已自动选好模型 ${models[0]}，可以直接对话`;
      }
    }
    if (formKeyRef.current === key) setForm(null);
    s.showNotice((saved.keyStored
      ? `已保存 ${id}，密钥存本地凭据文件（不进数据库）`
      : `已保存 ${id}${editing?.keyTail ? '，密钥未改动' : '（还没存密钥，对话前记得补）'}`)
      + modelNote
      + (refreshErr
        ? `；但提供商列表没刷新出来（${refreshErr}），重新打开设置再看，别重复保存`
        : ''));
    releaseBusy(tok);
  };

  const doDelete = async (id: string) => {
    const wasCurrent = s.modelId?.startsWith(`${id} / `);
    const tok = claimBusy();
    if (!tok) { s.showNotice('正在处理上一项操作，稍候再删除'); return; }
    setBusy('delete');
    try {
      await api.deleteProvider(id);
    } catch (e) {
      s.showNotice(`删除失败：${errText(e)}`);
      releaseBusy(tok);
      setDeleteId(null);
      return;
    }
    // 删除已成功：刷新失败分开提示，不报「删除失败」
    let refreshErr = '';
    try { await s.refreshProviders(); } catch (e) { refreshErr = errText(e); }
    if (form?.editingId === id) setForm(null);
    s.showNotice(`已删除 ${id}，其配置和存储的 API 密钥已移除`
      + (wasCurrent ? '；它正是当前模型，已切回未选模型，重新选一个再对话' : '')
      + (refreshErr
        ? `；但提供商列表没刷新出来（${refreshErr}），重新打开设置再看`
        : ''));
    releaseBusy(tok);
    setDeleteId(null);
  };

  const switchMode = (mode: 'catalog' | 'custom') => {
    if (!form || form.editingId || form.mode === mode) return;
    setShowKey(false);
    setConn(null);
    setError(null);
    set({ mode, fetched: null, apiKey: '', modelsText: '', baseUrl: '', name: '', customId: '', freeOnly: false, signupUrl: undefined });
    lastSig.current = '';
  };

  return (
    <div className="mp-page">
      <div className="mp-head">
        <h3>模型</h3>
        <p className="mp-intro">
          填入各提供商的 API 密钥即可使用其模型。当前：
          <b>{slotModelName(s.modelId)}</b>
          {s.modelId ? `（${s.modelId}）` : '，点下方模型或在输入框下方选择'}
        </p>
      </div>
      {offline && (
        <div className="mp-empty">
          本地服务未连接，提供商配置保存在本地服务里，连上后再添加或编辑
          {s.providers.length > 0 && '；下方是上次读到的已添加提供商，仍可先选模型'}
        </div>
      )}
      {!offline && s.providers.length > 0 && (
        <div className="mp-sec">已添加的提供商（{s.providers.length}）</div>
      )}
      {s.providers.map((p) => (
        <div className="mp-card" key={p.id}>
          <div className="mp-card-main">
            <div className="mp-card-name">
              <b>{p.name}</b>
              {p.custom && <span className="mp-tag">自定义</span>}
              {p.keyTail && <span className="mp-dot" title="API 密钥已配置" />}
            </div>
            <div className="mp-state">
              {p.baseUrl || CATALOG_BASE[p.id.toLowerCase()] || '未填 API 地址'}
              {p.keyTail ? ` · 密钥 ${p.keyTail}` : ' · 未存密钥'}
            </div>
            <div className="mp-chips">
              {p.models.length === 0 && (
                <span className="mp-nomodel">未保存模型列表，点编辑补充</span>
              )}
              {p.models.map((m) => {
                const slot = `${p.id} / ${m}`;
                return (
                  <button
                    key={slot} title={slot}
                    className={`chip-btn${s.modelId === slot ? ' on' : ''}`}
                    onClick={() => { s.setModel(slot); s.showNotice(`已切换模型：${slot}`); }}
                  >{m}{s.modelId === slot ? ' ✓' : ''}</button>
                );
              })}
            </div>
          </div>
          <div className="mp-actions">
            <button
              className="btn-line sm" disabled={offline || busy !== null || !!form}
              title={form ? '先保存或取消当前编辑' : undefined}
              onClick={() => openEdit(p)}
            >编辑</button>
            <button
              className="btn-line sm mp-del" disabled={offline || busy !== null || !!form}
              title={form ? '先保存或取消当前编辑' : undefined}
              onClick={() => setDeleteId(p.id)}
            >删除</button>
          </div>
        </div>
      ))}

      {!form && !offline && s.providers.length === 0 && (
        <div className="mp-empty">还没有已保存的提供商，从下方添加一个，填密钥和模型就能对话</div>
      )}
      {!form && !offline && (
        <>
          <div className="mp-sec">免费模型一键配置（官方免费层）</div>
          <div className="mp-chips">
            {FREE_PRESETS.map((preset) => (
              <button key={preset.id} className="chip-btn"
                title={`${preset.quotaNote}。${preset.keyNote}${preset.privacyNote ? '。' + preset.privacyNote : ''}`}
                onClick={() => startGuide(preset)}>
                {preset.name}{s.providers.some((p) => p.id === preset.id || (preset.aliases ?? []).includes(p.id)) ? ' ✓' : ''}
              </button>
            ))}
          </div>
          <p className="mp-intro">点一家：自动打开官网领 key 页，你登录创建并复制 key，切回软件会自动填入、测试连接、拉取模型，最后点保存。key 是你自己的、只存本机。多源容灾：添加多家后在下方勾选备用模型，主模型限流/故障自动切换。免费额度由各提供商提供，可能调整。</p>
        </>
      )}
      {!form && !offline && s.models.length > 1 && (() => {
        const health = loadHealth();
        const states = loadLaneStates();
        const lanes: {
          key: 'chat' | 0 | 1 | 2; title: string;
          primary: string | null; chain: string[];
          state: typeof states.chat;
        }[] = [
          { key: 'chat', title: '单聊', primary: s.modelId,
            chain: chains.chat, state: states.chat },
          { key: 0, title: '多智能体 · 主智能体', primary: s.modelId,
            chain: chains.multi[0], state: states.multi[0] },
          { key: 1, title: '多智能体 · 副智能体 1',
            primary: s.multi.slots[1] || null,
            chain: chains.multi[1], state: states.multi[1] },
          { key: 2, title: '多智能体 · 副智能体 2',
            primary: s.multi.slots[2] || null,
            chain: chains.multi[2], state: states.multi[2] },
        ];
        const healthText = (slot: string) => {
          const h = health[slot];
          if (!h || h.ok + h.fail === 0) return `健康 ${healthScore(h)} · 未测过`;
          const rate = Math.round((h.ok / (h.ok + h.fail)) * 100);
          const lat = h.latencyEmaMs
            ? ` · 延迟 ${(h.latencyEmaMs / 1000).toFixed(1)}s` : '';
          const cat = h.lastCategory
            ? ` · 最近失败 ${CATEGORY_LABEL[h.lastCategory] ?? h.lastCategory}`
            : '';
          return `健康 ${healthScore(h)} · 成功率 ${rate}%${lat}${cat}`;
        };
        return (
          <>
            <div className="mp-sec">模型替补链（掉线自动切换）</div>
            <p className="mp-intro">
              每路按顺序配替补（最多 {MAX_SUBSTITUTES} 个）：主模型限流/掉线/超时
              同轮自动切替补继续，后续轮次走替补；主模型冷却期满后试探，
              连续成功 2 次才换回，不来回抖。替补能力弱于主模型时标「降级」。
            </p>
            {lanes.map((lane) => {
              const active = lane.state?.active;
              const onSub = !!(lane.primary && active
                && active !== lane.primary);
              const cooling = onSub && lane.state
                && lane.state.cooldownUntil > Date.now()
                ? Math.ceil((lane.state.cooldownUntil - Date.now()) / 1000)
                : 0;
              const addable = s.models.filter((m) =>
                m.id !== lane.primary && !lane.chain.includes(m.id));
              return (
                <div key={String(lane.key)} className="mp-chain">
                  <div className="mp-chain-head">
                    <b>{lane.title}</b>
                    <span>
                      主选 {lane.primary ?? '未选'}
                      {onSub && (
                        <em className="mp-chain-sub">
                          替补中{isDegraded(lane.primary!, active!)
                            ? '·降级' : ''}：{active}
                          {cooling ? `（主模型冷却 ${cooling}s 后试探）`
                            : '（主模型待试探恢复）'}
                        </em>
                      )}
                    </span>
                  </div>
                  {lane.primary && (
                    <div className="mp-fallback-row">
                      <span>{lane.primary}（主选）</span>
                      <em>{healthText(lane.primary)}</em>
                    </div>
                  )}
                  {lane.chain.map((slot, i) => (
                    <div key={slot} className="mp-fallback-row">
                      <span>{i + 1}. {slot}
                        {lane.primary && isDegraded(lane.primary, slot)
                          ? '（弱于主选，替补时降级）' : ''}</span>
                      <em>{healthText(slot)}</em>
                      <button className="btn-line sm" aria-label="上移替补"
                        disabled={i === 0}
                        onClick={() => {
                          const next = [...lane.chain];
                          [next[i - 1], next[i]] = [next[i], next[i - 1]];
                          updateChain(lane.key, next);
                        }}>↑</button>
                      <button className="btn-line sm" aria-label="下移替补"
                        disabled={i === lane.chain.length - 1}
                        onClick={() => {
                          const next = [...lane.chain];
                          [next[i + 1], next[i]] = [next[i], next[i + 1]];
                          updateChain(lane.key, next);
                        }}>↓</button>
                      <button className="btn-line sm" aria-label="移除替补"
                        onClick={() => updateChain(lane.key,
                          lane.chain.filter((x) => x !== slot))}>✕</button>
                    </div>
                  ))}
                  {lane.chain.length < MAX_SUBSTITUTES
                    && addable.length > 0 && (
                    <McSelect
                      aria-label={`${lane.title}添加替补`}
                      value=""
                      placeholder="＋ 添加替补模型（按添加顺序尝试）"
                      options={addable.map((m) => ({
                        value: m.id,
                        label: `${m.id} · ${healthText(m.id)}`,
                      }))}
                      onChange={(v) => {
                        if (v) updateChain(lane.key, [...lane.chain, v]);
                      }}
                    />
                  )}
                </div>
              );
            })}
          </>
        );
      })()}
      {!form && !offline && (
        <div className="mp-addbar">
          <button onClick={() => openForm('catalog')}>＋ 第三方模型提供商</button>
          <button onClick={() => openForm('custom')}>＋ 自定义模型 API</button>
        </div>
      )}

      {form && (
        <div
          ref={formRef}
          className="mp-form"
          onKeyDown={(e) => {
            const tag = (e.target as HTMLElement).tagName;
            if (e.key === 'Enter' && !e.nativeEvent.isComposing
              && tag === 'INPUT'
              && (e.target as HTMLInputElement).type !== 'checkbox') {
              e.preventDefault();
              void doSave();
            }
          }}
        >
          <div className="mp-form-head">
            <b>{form.editingId ? `编辑 ${form.editingId}` : '添加提供商'}</b>
            {!form.editingId && (
              <div className="mp-modeseg">
                <button
                  className={form.mode === 'catalog' ? 'on' : ''}
                  onClick={() => switchMode('catalog')}
                >第三方提供商</button>
                <button
                  className={form.mode === 'custom' ? 'on' : ''}
                  onClick={() => switchMode('custom')}
                >自定义 API</button>
              </div>
            )}
          </div>
          <p className="mp-intro">
            {form.editingId
              ? '改完点保存生效；密钥留空表示不改已存的密钥。'
              : form.mode === 'custom'
                ? '连接中转站、自部署服务或其他 OpenAI 兼容接口，需填写 API 地址和模型。'
                : '从内置目录中选择 OpenAI、Anthropic、Kimi 等提供商，填入其 API 密钥即可使用。'}
          </p>
          {form.mode === 'custom' ? (
            <div className="mp-grid2">
              <div className="mp-field">
                <label>提供商 ID（小写字母、数字、连字符，创建后不可改）</label>
                <input
                  value={form.customId} disabled={!!form.editingId}
                  placeholder="my-relay"
                  onChange={(e) => set({ customId: e.target.value.toLowerCase() })}
                />
              </div>
              <div className="mp-field">
                <label>显示名称（留空用 ID）</label>
                <input
                  value={form.name} placeholder="如：我的中转站"
                  onChange={(e) => set({ name: e.target.value })}
                />
              </div>
            </div>
          ) : (
            <div className="mp-grid2">
              <div className="mp-field">
                <label>提供商{form.editingId ? '（创建后不可改）' : ''}</label>
                <McSelect
                  value={form.pick} disabled={!!form.editingId}
                  onChange={(pickValue) => {
                    setShowKey(false);
                    setError(null);
                    // 密钥属于某个提供商：换提供商时清掉已填密钥，
                    // 免得拿 A 的密钥去自动拉 B 的模型还报错看不懂
                    // 模型 ID 也属于上一家，一并清空免得存到新提供商名下
                    if (form.apiKey || form.modelsText) {
                      setConn({ text: '已切换提供商，之前填的密钥和模型已清空，填这个提供商的密钥后会自动拉取模型' });
                      lastSig.current = '';
                      set({ pick: pickValue, fetched: null, apiKey: '', modelsText: '', baseUrl: '', name: '', freeOnly: false, signupUrl: undefined });
                    } else {
                      setConn(null);
                      lastSig.current = '';
                      set({ pick: pickValue, fetched: null, modelsText: '', baseUrl: '', name: '', freeOnly: false, signupUrl: undefined });
                    }
                  }}
                  options={CATALOG_IDS.map((id) => ({
                    value: id,
                    label: id + (!form.editingId && s.providers.some((x) => x.id === id)
                      ? '（已添加）' : ''),
                  }))}
                />
              </div>
              <div className="mp-field">
                <label>显示名称（留空用 ID）</label>
                <input
                  value={form.name} placeholder={form.pick}
                  onChange={(e) => set({ name: e.target.value })}
                />
              </div>
            </div>
          )}
          {duplicate && (
            <div className="mp-warn">
              <span>提供商 {duplicate.id} 已经添加过了，这里保存会被拦下，点右边改已有的。</span>
              <button
                className="btn-line sm"
                onClick={() => openEdit(duplicate, form)}
              >
                改为编辑已有的
              </button>
            </div>
          )}
          <div className="mp-field">
            <label>API 地址{knownBase ? `（留空用内置地址 ${knownBase}）` : '（必填，该提供商无内置地址）'}</label>
            <input
              value={form.baseUrl}
              placeholder={knownBase || 'https://…/v1'}
              onChange={(e) => set({ baseUrl: e.target.value })}
            />
          </div>
          <div className="mp-field">
            <label>
              API 密钥{editing?.keyTail ? `（已存 ${editing.keyTail}，留空不改）` : ''}
            </label>
            <div className="mp-keyrow">
              <input
                type={showKey ? 'text' : 'password'}
                value={form.apiKey} autoComplete="off"
                placeholder={editing?.keyTail ? '输入新的 API 密钥' : '输入 API 密钥'}
                onChange={(e) => set({ apiKey: e.target.value })}
              />
              <button
                className="btn-line sm" type="button" aria-pressed={showKey}
                onClick={() => setShowKey((v) => !v)}
              >{showKey ? '隐藏' : '显示'}</button>
            </div>
          </div>
          <div className="fetch-row">
            <button
              className="btn-line" disabled={busy !== null}
              onClick={() => void doTest()}
            >{busy === 'test' ? '正在测试…' : '测试连接'}</button>
            <button
              className="btn-line" disabled={busy !== null}
              onClick={() => void doFetch()}
            >{busy === 'fetch' ? '正在拉取…' : '拉取模型列表'}</button>
          </div>
          {form.signupUrl && (
            <div className="fetch-row">
              <button
                className="btn-black" type="button"
                onClick={() => {
                  const preset = FREE_PRESETS.find(
                    (x) => x.signupUrl === form.signupUrl);
                  if (preset) startGuide(preset);
                  else window.open(form.signupUrl, '_blank', 'noopener');
                }}
              >{guide?.phase === 'waiting'
                ? '等待复制 key…（官网已打开）'
                : '一键配置：打开官网领 key'}</button>
              <button
                className="btn-line" type="button" disabled={busy !== null}
                onClick={() => void fillFromClipboard()}
              >从剪贴板填入</button>
            </div>
          )}
          <div className={`mp-conn${conn?.bad ? ' bad' : ''}`}>
            {conn?.text ?? '填入 API 密钥后会自动拉取模型，也可以点「测试连接」先验密钥'}
          </div>
          {form.fetched && (
            <div className="mp-fetched">
              <div className="mp-fetched-head">
                <span>已拉取 {form.fetched.length} 个模型，勾选要保存的</span>
                <span className="mp-fetched-ops">
                  <button onClick={() => setAllFetched(true)}>全选</button>
                  <button onClick={() => setAllFetched(false)}>全不选</button>
                </span>
              </div>
              <div className="mp-checks">
                {form.fetched.map((m) => {
                  const on = splitModels(form.modelsText).includes(m);
                  return (
                    <label className="model-check" key={m} title={m}>
                      <input type="checkbox" checked={on} onChange={() => toggleFetched(m)} />
                      <span>{m}</span>
                    </label>
                  );
                })}
              </div>
            </div>
          )}
          <div className="mp-field">
            <label>模型（模型 ID，逗号或换行分隔）</label>
            <textarea
              rows={2} value={form.modelsText}
              placeholder="如 deepseek-chat, deepseek-reasoner"
              onChange={(e) => set({ modelsText: e.target.value })}
            />
          </div>
          {error && <div className="form-err" role="alert">{error}</div>}
          <div className="mp-foot">
            <button
              className="btn-line"
              onClick={() => {
                const dirty = formSig(form) !== formBaseline.current;
                if (dirty && !cancelArmed) {
                  setCancelArmed(true);
                  setError('表单里有未保存的输入，再点一次「确认放弃」才会丢弃；想保留就点保存。');
                  return;
                }
                closeForm();
              }}
            >{cancelArmed ? '确认放弃（丢弃输入）' : '取消'}</button>
            <button
              className="btn-black" disabled={busy !== null}
              onClick={() => void doSave()}
            >{busy === 'save' ? '保存中…' : '保存'}</button>
          </div>
        </div>
      )}

      {!form && <EmbeddingSettings />}

      {deleteId && (
        <div className="mc-dlg" onClick={() => busy === null && setDeleteId(null)}>
          <div className="mc-card" onClick={(e) => e.stopPropagation()}>
            <h3>删除 {deleteId}？会移除其配置和存储的 API 密钥。
              {s.modelId?.startsWith(`${deleteId} / `)
                ? '它正是当前模型，删后需重新选模型。' : ''}</h3>
            <div className="mc-btns">
              <button
                className="mc-cancel" autoFocus disabled={busy !== null}
                onClick={() => setDeleteId(null)}
              >取消</button>
              <button
                className="mc-danger" disabled={busy !== null}
                onClick={() => void doDelete(deleteId)}
              >{busy === 'delete' ? '删除中…' : '删除'}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
