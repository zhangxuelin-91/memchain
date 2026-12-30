// 策略轮结构护栏（纯函数可单测，与 Rust blackboard 同口径）：
// 分诊先行、假设按验证成本排序、flag 多形态扫描、结论三查、
// 记忆 hint 来源标注。靠结构不靠堆方法论字数。
const TYPE_RULES = [
  ['pwn', /pwn|rop|栈溢出|堆溢出|checksec|libc|shellcode|\.elf\b/i, 'file/checksec/strings/readelf/gdb/pwntools', '探针：file/checksec/strings 先拿保护与入口证据'],
  ['reverse', /逆向|reverse|反编译|ghidra|jadx|apktool|\.apk\b|\.exe\b|校验函数/i, 'file/strings/ghidra/jadx', '探针：file/strings 先定位输入与校验分支证据'],
  ['web', /web|sql注入|xss|ssrf|上传绕过|http|网站|接口|cookie|jwt/i, 'curl/http_request/ffuf/sqlmap', '探针：curl 看响应头/源码/状态码基线证据'],
  ['crypto', /crypto|密码学|rsa|aes|异或|解密|加密|哈希|md5|sha/i, 'python3/openssl/hashcat/john', '探针：识别算法参数与已知明文/长度证据'],
  ['forensics', /取证|forensics|pcap|流量|内存镜像|volatility|binwalk|隐写|steg/i, 'file/binwalk/exiftool/tshark/vol', '探针：file/binwalk/exiftool 先拿文件结构证据'],
  ['code', /代码|bug|报错|修复|脚本|\.py\b|\.js\b|\.rs\b|编译/i, 'list_dir/read_file/run_command', '探针：list_dir/read_file 先定位入口与报错证据'],
];
export function userTaskOf(task) {
  const t = String(task || '');
  const b = t.indexOf('【用户任务·置顶永不折叠】');
  if (b >= 0) {
    const rest = t.slice(b + '【用户任务·置顶永不折叠】'.length);
    const e = rest.indexOf('【/用户任务】');
    if (e >= 0) return rest.slice(0, e).trim();
  }
  const i = t.indexOf('\n\n任务：');
  return i >= 0 ? t.slice(i + 5).trim() : t.trim();
}
export function triageTask(task) {
  const t = userTaskOf(task); // 串题隔离：种子只看用户任务
  let type = 'general', toolchain = 'list_dir/read_file/run_command', probe = '探针：先列目录/读入口拿事实证据';
  for (const [name, re, tools, p] of TYPE_RULES)
    if (re.test(t)) { type = name; toolchain = tools; probe = p; break; }
  const hard = (t.match(/flag|逆向|exploit|解密|pwn|取证|靶机|比赛|ctf/gi) || []).length;
  const solving = type !== 'general' || hard > 0;
  const difficulty = !solving ? 'simple'
    : (hard >= 2 || t.length > 1500 || /\.(elf|pcap|zip|apk|bin)\b/i.test(t)) ? 'hard'
    : 'medium';
  // 考虑清单代码化（TICK/STICK 原子项，短清单只在分诊出现）
  const attach = (t.match(/[\w.-]+\.(?:zip|elf|pcap|apk|py|js|bin|txt|png|jpg)\b/gi) || []).slice(0, 4);
  const checklist = [`附件:${attach.length ? attach.join(',') : '无'}`,
    `工具:${toolchain.split('/')[0]}先行`,
    `验证:${/flag|ctf/i.test(t) ? '形态/来源/复现三查' : '工具证据'}`,
    `输出:${/flag/i.test(t) ? 'flag形态' : '结论带证据'}`];
  return { type, difficulty, toolchain, probe, solving, checklist,
    text: `分诊：题型=${type} 难度=${difficulty} 工具链=${toolchain} 清单[${checklist.join('；')}]` };
}
// 验证成本：显式标签优先，其次关键词；越小越先验（最便宜先行）
export function intentCost(text) {
  const t = String(text || '');
  if (/成本[:：]?\s*(低|1)/.test(t)) return 1;
  if (/成本[:：]?\s*(高|3)/.test(t)) return 3;
  if (/成本[:：]?\s*(中|2)/.test(t)) return 2;
  if (/爆破|brute|angr|符号执行|全量|遍历全部|ghidra|反编译全部|hashcat/i.test(t)) return 3;
  if (/探针|grep|strings|file\b|checksec|list_dir|列目录|curl|查看|读取|基线|env_check/i.test(t)) return 1;
  return 2;
}
export function evidenceLevel(facts, refs) {
  let lvl = 0;
  for (const r of refs || []) {
    const f = facts[r]; if (!f || r === 0) continue;
    if (f.evidence && /工具|grep|curl|返回|校验|correct|输出|命中|状态码|0x/i.test(f.evidence)) lvl = Math.max(lvl, 2);
    else if (f.evidence) lvl = Math.max(lvl, 1);
  }
  return lvl; // 2 强 1 中 0 弱
}
export function orderIntents(intents, facts) {
  return [...intents].sort((a, b) =>
    intentCost(a.text) - intentCost(b.text)
    || evidenceLevel(facts, b.refs) - evidenceLevel(facts, a.refs)
    || a.id - b.id);
}
const SUSPECT = /fake|example|test|sample|decoy|placeholder|诱饵|假的|示例/i;
export function scanFlags(text) {
  const t = String(text || ''); const out = []; const seen = new Set();
  const push = (value, form) => {
    const v = value.trim().replace(/[，。；;、）)\]]+$/, '');
    if (v.length < 6 || seen.has(v)) return;
    seen.add(v);
    out.push({ value: v, form, suspect: SUSPECT.test(v) || /\{\s*(\.\.\.|xxx+|flag)\s*\}/i.test(v) });
  };
  for (const m of t.matchAll(/\b([A-Za-z][\w-]{1,24})\{([^}\s]{1,200})\}/g)) {
    // 占位符门（与 Rust plausible_flag 同口径）：模板
    // version{meth}/6x{1..128}/SOLVE_{sat}/_TIME_{dt:.2f}
    // 不是 flag，前缀须 flag-like 或内文>=8
    const inner = m[2];
    if (inner.includes('..') || inner.includes(':.')
      || /[,\u2026*?<>\[\]|{}]/.test(inner)
      || /xxx|todo|placeholder|your_flag|flag_here/i.test(inner)) continue;
    const low = m[1].toLowerCase();
    const plausible = low.includes('flag') || low.includes('ctf')
      || (m[1].length >= 3 && /^[A-Z0-9]+$/.test(m[1]))
      || inner.length >= 8;
    if (plausible) push(m[0], 'brace');
  }
  for (const m of t.matchAll(/\bflag\s*[:=]\s*([A-Za-z0-9_\-]{8,120})/gi)) push(m[1], 'kv');
  for (const m of t.matchAll(/\bFLAG-[A-Za-z0-9_\-]{6,120}/g)) push(m[0], 'dash');
  return out;
}
const UNTRUSTED = /题面|注释|readme|hint|提示里|源码注释/i;
const TOOL_EVID = /工具|grep|curl|http|返回|校验|correct|复现|输出|命中|状态码|脚本|运行|实测|ss |nmap|strings|file\b/i;
// 结论三查：形态 / 来源 / 复现。非 flag 任务不查形态。
export function verifyGoalTriple(goalText, supportFacts, task) {
  const flagTask = /flag|ctf|靶机|比赛/i.test(String(task || ''))
    || scanFlags(goalText).length > 0;
  const cands = scanFlags(goalText);
  const form = !flagTask || cands.some(c => !c.suspect);
  const evid = supportFacts.map(f => `${f.text} ${f.evidence || ''}`).join(' ');
  const source = supportFacts.some(f => f.evidence && TOOL_EVID.test(f.evidence))
    || (supportFacts.some(f => f.evidence) && !UNTRUSTED.test(evid));
  const sources = new Set(supportFacts.map(f => f.source));
  const reproduce = /复现|校验|correct|独立|二次|返回.*(成功|correct|200)/i.test(evid)
    || sources.size >= 2;
  return { form, source, reproduce, pass: form && source && reproduce,
    missing: [!form && '形态', !source && '来源', !reproduce && '复现'].filter(Boolean) };
}
// 记忆召回相关性门控：与任务零词重叠的经验不注入防误召带偏
export function memoryRelevant(hint, task) {
  const toks = x => new Set(String(x).toLowerCase().match(/[a-z0-9]{2,}|[\u4e00-\u9fff]{2}/g) || []);
  const a = toks(hint), b = toks(task);
  if (!a.size || !b.size) return false;
  let hit = 0; for (const t of a) if (b.has(t)) hit++;
  return hit >= 1;
}
export function labelMemoryHint(text, source = 'memory') {
  return `[同类题经验·来源:${source}·防误套:先验证适用条件再用] ${String(text).trim()}`;
}
// 长推理无工具证据截断提醒（结构反馈，非提示词堆字）
export function longReasoningWarning(text) {
  const t = String(text || '');
  if (t.length <= 2500) return null;
  if (/FACT[:：][^\n]*证据[:：]/.test(t) || TOOL_EVID.test(t)) return null;
  return '上一产出长推理无工具证据：先跑最小探针拿事实再推理，勿空想';
}
