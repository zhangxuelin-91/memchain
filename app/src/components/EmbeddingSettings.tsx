// 设置 → 模型「远程 embedding + 密钥能力总览」（分片 B）：
// embedding 此前只有 env/kv 暗门、无界面入口，现补齐选提供商+
// 填模型名+保存+真测试；总览逐项明说模型/转写/朗读/唱歌/SMTP/
// embedding 现在通不通、缺什么、在哪填，不假装连通。
import { useEffect, useState } from 'react';
import * as api from '../lib/api';
import { useAppStore } from '../store/useAppStore';
import { loadTtsCustom, ttsCustomGap } from '../lib/tts';
import { loadSvsCustom, svsConfigured } from '../lib/sing';
import McSelect from './McSelect';
import { errText } from '../lib/ui';

export default function EmbeddingSettings() {
  const s = useAppStore();
  const offline = s.conn !== 'online';
  const [cfg, setCfg] = useState<api.EmbeddingConfig | null>(null);
  const [provider, setProvider] = useState('');
  const [model, setModel] = useState('');
  const [busy, setBusy] = useState<'save' | 'test' | null>(null);
  const [status, setStatus] = useState<{ text: string; bad?: boolean } | null>(null);
  const [mailConfigured, setMailConfigured] = useState<boolean | null>(null);

  useEffect(() => {
    if (offline) return;
    let alive = true;
    api.getEmbeddingConfig()
      .then((c) => {
        if (!alive) return;
        setCfg(c);
        setProvider(c.provider);
        setModel(c.model);
      })
      .catch((e: unknown) => {
        if (alive) {
          setStatus({
            text: `embedding 配置没读出来：${errText(e)}`
              + '（旧版 core 没有这个接口时也会这样，更新后重试）',
            bad: true,
          });
        }
      });
    api.getMailConfig()
      .then((m) => { if (alive) setMailConfigured(m.configured); })
      .catch(() => { if (alive) setMailConfigured(null); });
    return () => { alive = false; };
  }, [offline]);

  const save = async (clear = false) => {
    if (busy) return;
    const p = clear ? '' : provider.trim();
    const m = clear ? '' : model.trim();
    if (!clear && (!p || !m)) {
      setStatus({
        text: '先选一个已添加的提供商并填 embedding 模型名'
          + '（如 text-embedding-3-small、BAAI/bge-m3），再保存；'
          + '想停用远程 embedding 点「停用」。',
        bad: true,
      });
      return;
    }
    setBusy('save');
    try {
      const r = await api.saveEmbeddingConfig({ provider: p, model: m });
      setCfg(r);
      if (clear) { setProvider(''); setModel(''); }
      setStatus({ text: r.hint });
      s.showNotice(r.hint);
    } catch (e) {
      setStatus({ text: `保存失败：${errText(e)}`, bad: true });
    } finally {
      setBusy(null);
    }
  };

  const test = async () => {
    if (busy) return;
    if (!provider.trim() || !model.trim()) {
      setStatus({
        text: '还没选 embedding 提供商/模型名：选好填好再测试，'
          + '测试会真调厂商 /embeddings 一条短文本。',
        bad: true,
      });
      return;
    }
    setBusy('test');
    setStatus({ text: '正在测试 embedding（真调厂商接口）…' });
    try {
      const r = await api.testEmbedding({ provider, model });
      setStatus({ text: `${r.hint}，耗时 ${r.latencyMs}ms。` });
    } catch (e) {
      setStatus({ text: errText(e), bad: true });
    } finally {
      setBusy(null);
    }
  };

  // 密钥能力总览：逐项真状态，缺什么、在哪填
  const withKey = s.providers.filter((p) => p.keyTail);
  const sttProvider = s.providers.find((p) =>
    p.models.some((m) => /whisper|transcribe|asr|paraformer|sensevoice|funasr/i.test(m))
    || /^(openai|groq|siliconflow)$/i.test(p.id));
  const ttsGap = ttsCustomGap(loadTtsCustom());
  const svsOn = svsConfigured(loadSvsCustom());
  const guide: { name: string; state: string; fill: string }[] = [
    {
      name: '聊天模型',
      state: withKey.length
        ? `已添加 ${s.providers.length} 家、${withKey.length} 家存了密钥`
        : '还没存任何模型密钥',
      fill: '本页上方添加提供商：选厂商或自定义地址，填你自己的 API 密钥，测试连接拉模型后保存',
    },
    {
      name: '语音转写（录音转文字）',
      state: sttProvider
        ? `可借 ${sttProvider.id} 的转写模型（whisper/SenseVoice 类）`
        : '没有带转写的提供商，录音只能靠浏览器识别（需联网，常不可用）',
      fill: '本页添加 Groq / OpenAI / 硅基流动任意一家并填密钥即可（自动借它的转写模型，不用单独填转写密钥）',
    },
    {
      name: '语音朗读',
      state: ttsGap ? '系统语音兜底可用（无密钥）；自定义引擎未配齐' : '自定义语音引擎已填（点测试验通）',
      fill: '设置 → 通用 → 自定义语音引擎：填地址+模型+密钥，如硅基流动 https://api.siliconflow.cn/v1 + FunAudioLLM/CosyVoice2-0.5B',
    },
    {
      name: '原调唱歌（真歌声）',
      state: svsOn ? 'SVS 引擎地址已填（点测试验通）' : '未配 SVS 引擎：只有按谱哼唱降级（非真人）',
      fill: '设置 → 通用 → 原调唱歌：先导简谱/MIDI；真唱需自部署 SVS（SoulX-Singer/DiffSinger 包 HTTP）填地址，或导出 MIDI 到 OpenUtau 渲染',
    },
    {
      name: '发信 SMTP（注册验证码）',
      state: mailConfigured === null
        ? '状态未读到（本地服务未连接或读取失败）'
        : mailConfigured ? '已配置（发测试邮件可验）' : '未配置：注册验证码发不出去',
      fill: '设置 → 账号 → 发信通道：服务器已预填 smtp.qq.com:465，只填发信邮箱 + SMTP 授权码（不是邮箱登录密码），保存后发测试邮件',
    },
    {
      name: '远程 embedding（语义检索）',
      state: cfg?.configured
        ? `已配置 ${cfg.provider} / ${cfg.model}（点测试验通）`
        : '未配置：记忆检索用本地哈希向量',
      fill: '就在下方：选已添加的提供商 + 填它的 embedding 模型名，密钥复用该提供商的，不用再填一份',
    },
  ];

  return (
    <>
      <div className="mp-sec" style={{ marginTop: 18 }}>远程 embedding（记忆语义检索）</div>
      <p className="mp-intro">
        {cfg?.hint
          ?? (offline
            ? '本地服务未连接，读不到 embedding 配置；连上后可选提供商配置。'
            : '正在读取 embedding 配置…')}
        {' '}密钥复用所选提供商已存的，不用再填一份；调不通时检索自动降级本地向量并标注，不冒充远程。
      </p>
      {!offline && (
        <>
          <div className="mp-grid2">
            <div className="mp-field">
              <label>embedding 提供商（已添加的）</label>
              <McSelect aria-label="embedding 提供商" value={provider}
                onChange={setProvider}
                options={[
                  { value: '', label: s.providers.length ? '请选择' : '还没添加提供商，先在上方添加' },
                  ...s.providers.map((p) => ({
                    value: p.id,
                    label: `${p.name}（${p.id}${p.keyTail ? '' : ' · 未存密钥'}）`,
                  })),
                ]} />
            </div>
            <div className="mp-field">
              <label>embedding 模型名</label>
              <input value={model} aria-label="embedding 模型名"
                placeholder="如 text-embedding-3-small / BAAI/bge-m3"
                onChange={(e) => setModel(e.target.value)} />
            </div>
          </div>
          <div className="fetch-row">
            <button className="btn-line" disabled={busy !== null}
              onClick={() => void test()}>
              {busy === 'test' ? '测试中…' : '测试 embedding（真调接口）'}</button>
            <button className="btn-line" disabled={busy !== null}
              onClick={() => void save()}>
              {busy === 'save' ? '保存中…' : '保存 embedding 配置'}</button>
            {cfg?.configured && (
              <button className="btn-line" disabled={busy !== null}
                onClick={() => void save(true)}>停用远程</button>
            )}
          </div>
          {status && (
            <p className={status.bad ? 'form-err' : 'mp-state'}
              role={status.bad ? 'alert' : undefined}
              style={{ lineHeight: 1.7 }}>{status.text}</p>
          )}
        </>
      )}
      <div className="mp-sec" style={{ marginTop: 18 }}>密钥能力总览（缺什么、在哪填）</div>
      {guide.map((g) => (
        <div className="set-row" key={g.name}>
          <div className="info"><b>{g.name}</b>
            <p>现状：{g.state}</p>
            <p>在哪填：{g.fill}</p></div>
        </div>
      ))}
      <p className="mp-intro" style={{ lineHeight: 1.75 }}>
        所有密钥都只存本机（提供商/SMTP 在本地凭据文件，朗读/SVS 在本机
        localStorage），不进代码、公开仓与配置导出；界面只显示尾号或不回显。
        没有你的密钥时，软件不会假装任何一项已连通——每一项都有真测试按钮，
        失败会明说原因。
      </p>
    </>
  );
}
