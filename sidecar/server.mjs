// 忆链 MemChain sidecar：本地服务薄层
// 业务逻辑全部在 Rust core 长驻服务（memchain-core）：账号/发信、
// 会话/消息/记忆/SLC、模型对话与多智能体、语音、插件/技能/MCP、
// 团队同步、文件/执行/权限、热更新全链。sidecar 只做：
// - HTTP 路由转发（/api/* → core op，响应体由 core 组装原样回）
// - 局域网团队入口（监听 0.0.0.0，非本机只放行 team join/pull/push/invite；
//   队长地址读本机网卡喂 core 分类，门禁见 [lan] 段）
// - 静态前端托管（frontend-dist）
// - core 子进程监管（主/更新/速答三长驻进程）与更新定时器
// - 更新落地后重启自身（壳监管模式下退出待看门狗拉起）
// 密钥纪律：API key/SMTP 授权码只在 data/credentials.json（0600）
// 与环境变量里，core 按需读取，sidecar 不接触、不回显。
import { createServer } from 'node:http';
import { bootstrapPrompt, buildSegmentCheckpoint, capSystemPrompt, estimateTokensJs, explorePrompt, isContinuationTask, makeSuperBoard, reasonPrompt, resumeTokenAllowed, segmentSignature, SYSTEM_PROMPT_CAP_CHARS, TOOL_CALL_SOFT_CAP } from './super-board.mjs';
import { cacheUsageText, normalizeCacheUsage, shardMetaOf } from './prompt-cache.mjs';
import { createNarrator, createEventDeduper } from './narration.mjs';
import { evidenceChainWp, salvagePartial } from './innovation.mjs';
import { isDegraded, runWithFailover, sanitizeLaneState } from './failover.mjs';
import { analyzeVision, florenceAdapter, rapidOcrAdapter, renderVisionForModel, visionBoardLines } from './vision.mjs';
import { classifyDifficulty, planLanes, escalateAfterBootstrap, makeLaneTracker, summaryPrompt, earlyStopSaved, laneSpecialty, specialtyScore, verifyPrompt, arbitrateInjection, knowledgeSummaryBlock, knowledgeSummaryBlockReport, assessDowngrade, INJECTION_PRIORITY } from './efficiency.mjs';
import { guardConclusion, shouldPivot } from './solution-gate.mjs';
import { planAttachment, attachmentPlanText, attachmentsFromTask, speculativePrefetch, planMemoryWarmup } from './pipeline.mjs';
import { readFile, mkdir } from 'node:fs/promises';
import { existsSync, statSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve, relative, isAbsolute } from 'node:path';
import { homedir, networkInterfaces } from 'node:os';
import { spawn } from 'node:child_process';
import { randomBytes, createHash, timingSafeEqual, generateKeyPairSync, createPublicKey, createPrivateKey, diffieHellman, hkdfSync, createCipheriv, createDecipheriv } from 'node:crypto';

// [winpath:start] Windows 路径纯字符串规范化（旧 core 兼容垫片）
// 逻辑真值与单测在 Rust memchain-core sandbox::relativize_to_workspace
// / scrub_verbatim_text；本段不能删：热更新换不了已装旧 core，
// 垫片须在转发前完成（见下）。新 core 自身已等价判定，垫片对它无害。
// 根因：旧 core 在 Windows 上 canonicalize workspace 得到扩展路径
// \\?\C:\...\workspace，前端/sidecar 传普通 C:\...\workspace\文件 时
// core 的 starts_with 组件比较必失败，连默认 path/cwd（=workspace 本身）
// 都被「工作区内修改」档拒绝。热更新换不了 core，sidecar 在转发前把
// workspace 内的绝对路径转成相对路径（core 拼到其规范 workspace 后
// 必然在内），响应再把 \\?\ 前缀剥掉，旧 core 即可用。
// 剥离 Windows 扩展路径前缀 \\?\（Node realpath 对该形式入口报 EISDIR，壳已剥离，这里再防一层）
const stripVerbatim = p => typeof p === 'string'
  ? p.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '')
    .replace(/^\/\/\?\/UNC\//i, '//').replace(/^\/\/\?\//, '')
  : p;
const dunce = stripVerbatim;
// 文本中任意位置的扩展前缀（错误 hint 里嵌的路径）一并剥掉，不露给用户
const scrubVerbatimText = s => typeof s === 'string'
  ? s.replace(/\\\\\?\\UNC\\/gi, '\\\\').replace(/\\\\\?\\/g, '')
    .replace(/\/\/\?\/UNC\//gi, '//').replace(/\/\/\?\//g, '')
  : s;
// 词法分段：统一斜杠、消解 ./.. 与重复分隔符；root 区分盘符/UNC/POSIX/相对。
// 纯字符串实现，不依赖宿主平台的 path 语义（Linux 上也能判 Windows 路径）。
function pathSegments(p) {
  const s = stripVerbatim(String(p)).replace(/\\/g, '/');
  let root = ''; let rest = s; let win = false;
  const drive = /^([a-zA-Z]):(\/|$)/.exec(s);
  if (drive) { root = drive[1].toLowerCase() + ':'; rest = s.slice(2); win = true; }
  else if (s.startsWith('//')) { root = '//'; rest = s.slice(2); win = true; }
  else if (s.startsWith('/')) { root = '/'; rest = s.slice(1); }
  const segs = [];
  for (const seg of rest.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      // UNC 的 server/share 两段不可被 .. 吃掉；相对路径的 .. 保留原样交 core 判定
      const floor = root === '//' ? Math.min(2, segs.length) : 0;
      if (segs.length > floor) segs.pop();
      else if (!root) segs.push('..');
      continue;
    }
    segs.push(seg);
  }
  return { root, segs, win };
}
// p 在 workspace 内（大小写/斜杠/verbatim 形式等价）→ 相对路径，根目录本身 → '.'
// （不能用空串：旧 core 把空 path/cwd 当缺失、回退成绝对 workspace 又被拒）。
// 相对路径与 workspace 外的绝对路径只剥 verbatim 前缀原样交 core 按权限档判定，
// sidecar 不越权放行也不误拦完全权限档。
function relativizeToWorkspace(p, workspace) {
  if (typeof p !== 'string' || !p) return p;
  const a = pathSegments(p); const b = pathSegments(workspace);
  if (!a.root || a.root !== b.root || a.segs.length < b.segs.length)
    return stripVerbatim(p);
  const fold = a.win || b.win || process.platform === 'win32';
  for (let i = 0; i < b.segs.length; i++) {
    const x = fold ? a.segs[i].toLowerCase() : a.segs[i];
    const y = fold ? b.segs[i].toLowerCase() : b.segs[i];
    if (x !== y) return stripVerbatim(p);
  }
  return a.segs.slice(b.segs.length).join('/') || '.';
}
// [winpath:end]

// [lan:start] 局域网门禁（分类排序已下沉 Rust core）
// 队长地址分类排序/去重/空结果指引在 Rust op team.lanAddress
// （真值 memchain-team lan::rank_lan_addresses），sidecar 只读
// 本机网卡拍平喂给 core，不再留同规则 JS 镜像双份维护。
// 门禁必须留 sidecar：它在请求进 core 之前把关（非本机只放行
// team join/pull/push/invite，邀请码与远程 push 权限在 core 把关；
// 会话/文件/执行/模型等
// 其余接口一律只限本机），且不能为每请求往返串行 core 通道。
function parseIpv4(s) {
  if (typeof s !== 'string') return null;
  const parts = s.split('.');
  if (parts.length !== 4) return null;
  const out = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part) || (part.length > 1 && part[0] === '0'))
      return null;
    const v = Number(part);
    if (v > 255) return null;
    out.push(v);
  }
  return out;
}
function isLoopbackRemote(addr) {
  if (typeof addr !== 'string' || !addr) return false;
  const a = addr.toLowerCase().replace(/^::ffff:/, '');
  if (a === '::1') return true;
  const o = parseIpv4(a);
  return !!o && o[0] === 127;
}
function isLanAllowedRequest(method, path) {
  return (method === 'GET' && path === '/api/team/pull')
    || (method === 'POST' && path === '/api/team/join')
    || (method === 'POST' && path === '/api/team/push')
    // 好友直邀收件：只收邀请进收件箱，不自动进房（core 校验
    // 局域网地址+房间码、去重过期，接受才走 join）
    || (method === 'POST' && path === '/api/team/invite')
    // 直邀前身份确认：只回信标本就公开的发现 id/port
    || (method === 'GET' && path === '/api/team/identity')
    // 好友系统（0.4.70）：申请/同意/拒绝/私信收件，校验与
    // 限流在 [friends] 段；私信只收已同意好友，未同意直拒
    || (method === 'POST' && path === '/api/team/friend-request')
    || (method === 'POST' && path === '/api/team/friend-accepted')
    || (method === 'POST' && path === '/api/team/friend-declined')
    || (method === 'POST' && path === '/api/team/friend-dm')
    // 队长分配模型中转（0.4.71）：授权投递/接受回执/撤销
    // 通知/中转调用，令牌校验与限流在 [model-relay] 段；
    // 密钥不出队长机，队友只持中转令牌
    || (method === 'POST' && path === '/api/team/model-relay-offer')
    || (method === 'POST' && path === '/api/team/model-relay-accept')
    || (method === 'POST' && path === '/api/team/model-relay-decline')
    || (method === 'POST' && path === '/api/team/model-relay-revoke-notice')
    || (method === 'POST' && path === '/api/team/model-relay-chat')
    // 超级智能体（0.4.98）：队长申请用队员模型，队员弹窗
    // 同意后授权回队长机，调用经队员机中转密钥不出队员机
    || (method === 'POST' && path === '/api/team/super-agent-request')
    || (method === 'POST' && path === '/api/team/super-agent-grant')
    || (method === 'POST' && path === '/api/team/super-agent-decline')
    || (method === 'POST' && path === '/api/team/super-agent-revoke-notice');
}
// [lan:end]
const here = dunce(dirname(fileURLToPath(import.meta.url)));
const appRoot = join(here, '..'); // 应用根：sidecar/ 与 frontend-dist/ 的父目录
const frontendDistRoot = join(appRoot, 'frontend-dist');
const dataDir = resolve(dunce(process.env.MEMCHAIN_DATA_DIR) || join(here, '..', 'data'));
const dbPath = join(dataDir, 'memchain.db');
const credPath = join(dataDir, 'credentials.json');
const port = +(process.env.MEMCHAIN_PORT || 17890);
const VERSION = '0.7.21';
// 内核命名同源：BEST内核，版本以 core health 的
// kernelVersion/coreVersion 为准（sidecar VERSION 是
// 代码版本，两者同显、不同版 coreMismatch 明示）
const KERNEL_NAME = 'BEST内核';
const kernelVersionOf = () =>
  lastHealthBody?.kernelVersion || lastHealthBody?.coreVersion || null;
const kernelLabel = () => {
  const v = kernelVersionOf();
  return v ? `${KERNEL_NAME} ${v}（coreVersion=${v}）`
    : `${KERNEL_NAME}（coreVersion=未知·旧core或未启动）`;
};
// 默认工作区：壳传 MEMCHAIN_WORKSPACE=AppData/workspace 并预创建；
// 无壳直跑时回退应用根 workspace。目录建不出来（被同名文件占、权限、
// 只读安装目录）时退到数据目录下 workspace 再退用户目录，宁可换个
// 真能用的工作区并在 health/perm 如实回报，也不整机起不来。
let workspaceRoot = resolve(dunce(process.env.MEMCHAIN_WORKSPACE) || join(here, '..', 'workspace'));
try { await mkdir(dataDir, { recursive: true }); }
catch (e) { console.error('数据目录无法创建（权限或磁盘问题）：', e.message); process.exit(2); }
{
  const candidates = [workspaceRoot, join(dataDir, 'workspace'),
    join(homedir(), '.memchain', 'workspace')];
  let lastErr = null; let ready = false;
  for (const cand of candidates) {
    try {
      await mkdir(cand, { recursive: true });
      if (!statSync(cand).isDirectory()) throw new Error('不是目录');
      if (cand !== workspaceRoot)
        console.error(`工作区 ${workspaceRoot} 不可用（${lastErr?.message}），改用 ${cand}`);
      workspaceRoot = cand; ready = true; break;
    } catch (e) { lastErr = e; }
  }
  if (!ready) {
    console.error('工作目录无法创建（权限或磁盘问题）：', lastErr?.message);
    process.exit(2);
  }
}
process.on('uncaughtException', e => { console.error('本地服务未捕获异常，退出待壳重启：', e); process.exit(3); });
process.on('unhandledRejection', e => { console.error('本地服务未处理拒绝（继续运行）：', e); });

function json(res, code, obj) {
  if (res.destroyed || res.writableEnded) return;
  const safe = Number.isInteger(code) && code >= 100 && code <= 599 ? code : 500;
  try {
    res.writeHead(safe, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(obj ?? { ok: false, hint: '操作失败' }));
  } catch { /* 前端已断连，响应无处可送 */ }
}
async function bodyJson(req, maxChars = 3e7) {
  if (req.__bodyCache !== undefined) return req.__bodyCache;
  const chunks = []; let bytes = 0;
  for await (const c of req) {
    chunks.push(c); bytes += c.length;
    if (bytes > maxChars) {
      const e = new Error('请求内容过大，已拒绝（插件离线包上限 64MB）');
      e.status = 413;
      throw e;
    }
  }
  const b = Buffer.concat(chunks).toString('utf8');
  if(!b) return (req.__bodyCache = {}); try { return (req.__bodyCache = JSON.parse(b)); } catch { const e=new Error('请求内容格式不对，请刷新界面后重试'); e.status=400; throw e; }
}

// ---------- Rust 核心（memchain-core）长驻通道 ----------
// 通道按延迟分级（同通道串行，长 op 绝不能与探活同道）：
// main 业务；update 更新落地/自动轮；health 只跑 app.health
// 探活；aux 无状态速答；long 知识同步/Skill 全盘扫描；
// voice 转写。旧版 health 与知识同步（启动自动跑、单路 25s
// 三路串行）同在 aux：health 排队超时，壳看门狗连续判死
// 杀整棵进程树，Rust 记忆引擎断连、更新 tick 一并被杀，
// 重启后知识同步再堵——更新永远落不了地（0.4.27 实机）。
// [corecrash:start] core 崩溃诊断与自动重启熔断（纯函数，单测抽取本段）
// 2026-12-27 实机 0.6.0 建房失败：core 退出码 3221225781
// （0xC0000135 STATUS_DLL_NOT_FOUND）——进程连 main 都没进就被
// Windows 加载器杀掉，最常见是缺 VC++ 运行时 DLL。此前报错只甩
// 退出码+「下次请求自动重启」：缺 DLL 时重启多少次都一样，是假恢复。
// 口径：确定性加载失败（缺 DLL/入口点/映像损坏）立刻熔断、不反复
// 拉起，报错写明最可能缺什么+出路；瞬时崩溃仍下次请求自动重启，
// 但连续快速失败达上限同样熔断并明示已自动重启几次仍失败。
// 熔断不是永久：冷却后允许再试（用户装好运行时不用重启忆链），
// core 二进制被替换（重装/修复包，mtime/size 变）立即解除。
const CORE_EXIT_DIAGNOSES = {
  3221225781: { kind: 'dll_missing', deterministic: true,
    hint: 'Rust 核心起不来：这台电脑缺它要用的系统组件（Windows 退出码 0xC0000135，缺 DLL），最常见是缺微软 VC++ 运行时 VCRUNTIME140.dll / VCRUNTIME140_1.dll / MSVCP140.dll。出路二选一：①安装微软官方「VC++ 2015-2022 x64 运行时」后重试；②重装带静态运行时修复的最新版忆链安装包（装完不用再装 VC++）。自动重启补不回缺失的 DLL，已停止反复拉起。' },
  3221225785: { kind: 'entrypoint_missing', deterministic: true,
    hint: 'Rust 核心起不来：系统组件版本太旧、缺它要用的函数入口（Windows 退出码 0xC0000139），最常见是 VC++ 运行时版本过旧。出路：安装微软官方「VC++ 2015-2022 x64 运行时」最新版，或重装带静态运行时修复的最新版忆链安装包。自动重启解决不了版本问题，已停止反复拉起。' },
  3221225595: { kind: 'bad_image', deterministic: true,
    hint: 'Rust 核心起不来：核心程序文件损坏或与这台电脑架构不匹配（Windows 退出码 0xC000007B）。出路：重新下载并重装最新版忆链安装包（覆盖安装，数据保留）；还不行把忆链加入杀毒软件信任后再装。已停止反复拉起。' },
  3221225477: { kind: 'access_violation', deterministic: false,
    hint: 'Rust 核心崩溃了（Windows 退出码 0xC0000005，访问冲突）。下次请求会自动重启核心；若反复出现请重装最新版忆链安装包并把启动日志发给维护者。' },
};
function coreExitDiagnosis(code) {
  if (typeof code === 'number' && CORE_EXIT_DIAGNOSES[code])
    return { code, ...CORE_EXIT_DIAGNOSES[code] };
  return { code: code ?? null, kind: 'exited', deterministic: false,
    hint: 'Rust 核心进程已退出（code ' + code + '），下次请求自动重启' };
}
// 熔断判定：diag=本次退出诊断，fastFails=含本次的连续快速失败数
// （启动后没成功应答过任何请求就退出）。返回冷却毫秒，0=不熔断。
const CORE_FAST_FAIL_LIMIT = 3;
const CORE_DETERMINISTIC_COOLDOWN_MS = 60000;
const CORE_FAST_FAIL_COOLDOWN_MS = 30000;
function coreBreakerCooldownMs(diag, fastFails) {
  if (diag && diag.deterministic) return CORE_DETERMINISTIC_COOLDOWN_MS;
  if (fastFails >= CORE_FAST_FAIL_LIMIT) return CORE_FAST_FAIL_COOLDOWN_MS;
  return 0;
}
function coreBrokenHint(diag, fastFails) {
  if (diag && diag.deterministic) return diag.hint;
  return 'Rust 核心自动重启已连续失败 ' + fastFails
    + ' 次（每次刚启动就退出），已暂停自动拉起 30 秒防空转。'
    + '请先重装最新版忆链安装包；还不行把启动日志发给维护者。'
    + (diag ? '最近一次：' + diag.hint : '');
}
// [corecrash:end]
function coreBin() {
  const exe = process.platform === 'win32' ? 'memchain-core.exe' : 'memchain-core';
  // 显式指定 MEMCHAIN_CORE_BIN 即权威：指错就如实无核心，不悄悄换别的二进制
  if (process.env.MEMCHAIN_CORE_BIN) {
    const pinned = dunce(process.env.MEMCHAIN_CORE_BIN);
    return existsSync(pinned) ? pinned : null;
  }
  const cands = [
    join(here, '..', 'target', 'release', exe),
    join(here, '..', 'memchain-core', 'target', 'release', exe),
    join(here, '..', 'core', exe), join(here, exe)].filter(Boolean);
  return cands.find(c => existsSync(c)) || null;
}
const channels = {
  main: { proc: null, buf: '', waiters: [], chain: Promise.resolve() },
  update: { proc: null, buf: '', waiters: [], chain: Promise.resolve() },
  aux: { proc: null, buf: '', waiters: [], chain: Promise.resolve() },
  health: { proc: null, buf: '', waiters: [], chain: Promise.resolve() },
  long: { proc: null, buf: '', waiters: [], chain: Promise.resolve() },
  voice: { proc: null, buf: '', waiters: [], chain: Promise.resolve() },
  // read：会话/记忆/知识只读速答，chat/multi 长跑时右栏不排队过期
  read: { proc: null, buf: '', waiters: [], chain: Promise.resolve() },
  // model：提炼/语义改/优化/探测等模型长调用，不堵 main 业务写
  model: { proc: null, buf: '', waiters: [], chain: Promise.resolve() },
  multi: { proc: null, buf: '', waiters: [], chain: Promise.resolve() },
  exec: { proc: null, buf: '', waiters: [], chain: Promise.resolve() },
  // team：成员侧长轮询 mirror/pushRemote 专道，挂起等队长机
  // 事件时不堵本机业务主通道（mirror/pushRemote 无房间状态，
  // 独立 core 进程安全；房间真值只在队长机 main 通道进程）。
  team: { proc: null, buf: '', waiters: [], chain: Promise.resolve() },
  // teamSend：成员发送专道。mirror 长轮询最长挂 25s，若与
  // pushRemote 同道，发送要排在自己的长轮询后面（平均 +10s，
  // 审计 P0）；发送无房间状态，独立进程安全。
  teamSend: { proc: null, buf: '', waiters: [], chain: Promise.resolve() },
  // teamRoom：队长机房间四件套独占通道。房间状态在 core 进程
  // 内存，全部房间 op 必须同进程防分叉；独立于 main 后队长
  // 生成回复/多智能体长 op 不再堵成员 join/push/pull（审计 P0）。
  teamRoom: { proc: null, buf: '', waiters: [], chain: Promise.resolve() },
  // chat0-2：对话生成池。busy 按对话解锁后，不同对话的
  // chat.send 必须真并行，不能再全排 main 串行队列等
  // 120 秒排队超时（0.5.1 只解了前端 busy，后端仍串行）。
  // 无会话 id 的对话/超级汇总路走此池挑最闲；有会话的
  // 对话按会话哈希分道保序、超级每路独立道（laneChannel）。
  // 进程按需拉起，DB 为 WAL+busy_timeout，多进程同库安全。
  chat0: { proc: null, buf: '', waiters: [], chain: Promise.resolve(), active: 0 },
  chat1: { proc: null, buf: '', waiters: [], chain: Promise.resolve(), active: 0 },
  chat2: { proc: null, buf: '', waiters: [], chain: Promise.resolve(), active: 0 },
  // multi0-1：多智能体池。单 multi 通道时第二个对话的多
  // 智能体只能排队，60 秒排队超时直接失败；两池真并行。
  multi0: { proc: null, buf: '', waiters: [], chain: Promise.resolve(), active: 0 },
  multi1: { proc: null, buf: '', waiters: [], chain: Promise.resolve(), active: 0 },
};
const CHAT_POOL = ['chat0', 'chat1', 'chat2'];
function pickChatChannel() {
  return CHAT_POOL.reduce((best, name) =>
    (channels[name].active ?? 0) < (channels[best].active ?? 0)
      ? name : best, CHAT_POOL[0]);
}
const MULTI_POOL = ['multi0', 'multi1'];
function pickMultiChannel() {
  return MULTI_POOL.reduce((best, name) =>
    (channels[name].active ?? 0) < (channels[best].active ?? 0)
      ? name : best, MULTI_POOL[0]);
}
// 在途生成计数：热更新落地/自动轮需要重启 sidecar 时，
// 有生成在跑就延迟重启，生成全部结束再重启——只拦前端
// reload 不够，restartSelf 杀全部 core 照样打断生成。
let activeGenerations = 0;
let pendingRestart = false;
function endGeneration() {
  activeGenerations = Math.max(0, activeGenerations - 1);
  if (pendingRestart && activeGenerations === 0) {
    pendingRestart = false;
    restartSelf();
  }
}
// 一次生成 HTTP 响应计一路：finish/close 任一先到即结束
// （停止断开也算结束，待重启随即执行不干等）。
function trackResponseGeneration(res) {
  activeGenerations += 1;
  let done = false;
  const end = () => { if (!done) { done = true; endGeneration(); } };
  res.once('finish', end);
  res.once('close', end);
}
// 停止/超时杀整棵进程树：只杀 core 直系，run_command 的
// shell/工具子进程还活着继续烧 CPU/改文件（Avery 实机停止慢）。
function killCoreTree(c) {
  if (!c) return;
  c.__mcIntentional = true; // 主动杀（超时/停止）：不计崩溃熔断
  if (c.killed) return;
  const pid = c.pid;
  try {
    if (process.platform === 'win32' && pid) {
      spawn('taskkill', ['/T', '/F', '/PID', String(pid)],
        { stdio: 'ignore', windowsHide: true }).on('error', () => {});
    } else if (pid) {
      // 先递归杀后代（工具自成进程组，组杀够不着），再杀 core
      spawn('sh', ['-c',
        'kill_tree(){ for p in $(pgrep -P "$1" 2>/dev/null); do kill_tree "$p"; done; kill -KILL "$1" 2>/dev/null; }; kill_tree "$1"',
        'sh', String(pid)], { stdio: 'ignore' }).on('error', () => {});
    }
  } catch { /* 兜底直系杀 */ }
  try { c.kill(); } catch {}
}
function coreBinStamp(bin) {
  try { const st = statSync(bin); return st.mtimeMs + ':' + st.size; }
  catch { return ''; }
}
function ensureCore(ch, channel = 'main') {
  if (ch.proc && !ch.proc.killed) return ch.proc;
  const bin = coreBin(); if (!bin) return null;
  if (ch.brokenUntil && Date.now() < ch.brokenUntil) {
    // core 文件被替换（重装修复包）立即解除熔断，不等冷却
    if (coreBinStamp(bin) === ch.brokenStamp) return null;
    ch.brokenUntil = 0; ch.fastFails = 0; ch.brokenHint = '';
  }
  // 发现信标只由 aux 进程广播：多通道各广播一份且昵称/指纹
  // 只更新到 aux，其余进程占位名信标会让好友可见性闪烁
  const c = spawn(bin, [], { env: { ...process.env,
    MEMCHAIN_DISCOVERY: channel === 'aux'
      ? (process.env.MEMCHAIN_DISCOVERY ?? '1') : '0' } });
  ch.proc = c; ch.buf = '';
  c.__mcSpawnedAt = Date.now(); c.__mcServed = false;
  c.stdout.setEncoding('utf8');
  c.stdout.on('data', d => {
    if (ch.proc !== c) return; // 旧代进程迟到输出不串给新请求
    ch.buf += d;
    let i;
    while ((i = ch.buf.indexOf('\n')) >= 0) {
      const line = ch.buf.slice(0, i); ch.buf = ch.buf.slice(i + 1);
      const w = ch.waiters[0]; if (!w) continue;
      let parsed; try { parsed = JSON.parse(line); } catch { continue; }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      if (parsed.event && parsed.event !== 'done' && parsed.event !== 'error') {
        if (w.onEvent) w.onEvent(parsed);
        continue; // 事件行不消费 waiter，真终局还在后面
      }
      ch.waiters.shift(); clearTimeout(w.timer);
      c.__mcServed = true; ch.fastFails = 0;
      w.resolve(parsed);
    }
  });
  let died = false;
  const die = e => {
    if (died) return; died = true;
    if (ch.proc === c) ch.proc = null;
    const ws = ch.waiters.filter(w => w.proc === c);
    ch.waiters = ch.waiters.filter(w => w.proc !== c);
    for (const w of ws) { clearTimeout(w.timer); w.reject(e || new Error('Rust 核心进程已退出')); }
  };
  c.on('error', die);
  c.stdin.on('error', die);
  c.stdout.on('error', die);
  c.on('close', code => {
    const diag = coreExitDiagnosis(code);
    if (!c.__mcIntentional) {
      const fast = !c.__mcServed
        && Date.now() - (c.__mcSpawnedAt || 0) < 10000;
      ch.fastFails = fast ? (ch.fastFails || 0) + 1 : 0;
      const cooldown = coreBreakerCooldownMs(diag, ch.fastFails);
      if (cooldown > 0) {
        ch.brokenUntil = Date.now() + cooldown;
        ch.brokenStamp = coreBinStamp(coreBin() || '');
        ch.brokenHint = coreBrokenHint(diag, ch.fastFails);
        console.error('Rust 核心通道 ' + channel + ' 熔断：' + ch.brokenHint);
      }
    }
    const tail = ch.lastErr ? '：' + ch.lastErr.trim().slice(-500) : '';
    const e = new Error(diag.hint + (diag.deterministic ? '' : tail));
    e.coreExitKind = diag.kind; e.coreExitCode = code;
    die(e);
  });
  let errTail=''; c.stderr.setEncoding('utf8'); c.stderr.on('data', d=>{ errTail=(errTail+d).slice(-2000); ch.lastErr=errTail; });
  return c;
}
// 排队与执行分开计时：排队超时（还没轮到）直接拒绝且不
// 执行、不杀正在跑的 core；轮到后执行预算从头算（旧版排队
// 吃执行预算，op 常死在执行中途、副作用半成品+进程被杀）。
// 执行超时杀进程断代（迟到响应会串给下一个 waiter）；流式
// op 带 idleMs 时每个事件行续期（chat 长推理有 delta 就不
// 被绝对时限掐死，静默 idleMs 才判卡死）。通道语义不变：
// 同通道串行、waiters FIFO、事件行不占终局。
function callCore(reqObj, timeoutMs, onEvent, channel = 'main', opts = {}) {
  const ch = channels[channel];
  ch.active = (ch.active ?? 0) + 1;
  const limit = timeoutMs ?? 40000;
  const queueLimit = opts.queueTimeoutMs ?? limit;
  let started = false;
  let settled = false;
  let waiter = null;
  let queueTimer = null, execTimer = null;
  let settleResolve; let settleReject;
  const clearTimers = () => { clearTimeout(queueTimer); clearTimeout(execTimer); };
  let onAbort = null;
  const detachAbort = () => {
    if (onAbort && opts.signal) opts.signal.removeEventListener('abort', onAbort);
    onAbort = null;
  };
  const p = new Promise((resolve2, reject) => {
    settleResolve = v => {
      if (settled) return;
      settled = true; ch.active = Math.max(0, (ch.active ?? 1) - 1);
      clearTimers(); detachAbort(); resolve2(v);
    };
    settleReject = e => {
      if (settled) return;
      settled = true; ch.active = Math.max(0, (ch.active ?? 1) - 1);
      clearTimers(); detachAbort(); reject(e);
    };
  });
  const armExec = ms => {
    clearTimeout(execTimer);
    execTimer = setTimeout(() => {
      if (settled) return;
      const c = waiter?.proc;
      ch.waiters = ch.waiters.filter(w => w !== waiter);
      if (c) {
        killCoreTree(c);
        if (ch.proc === c) ch.proc = null;
      }
      settleReject(new Error('Rust 核心响应超时'));
    }, ms);
    if (waiter) waiter.timer = execTimer;
  };
  if (opts.signal) {
    onAbort = () => {
      if (settled) return;
      const c = waiter?.proc;
      if (waiter) ch.waiters = ch.waiters.filter(w => w !== waiter);
      if (started && c) {
        killCoreTree(c);
        if (ch.proc === c) ch.proc = null;
      }
      const e = new Error('已停止生成'); e.name = 'AbortError';
      settleReject(e);
    };
    if (opts.signal.aborted) queueMicrotask(onAbort);
    else opts.signal.addEventListener('abort', onAbort, { once: true });
  }
  queueTimer = setTimeout(() => {
    if (settled || started) return;
    settleReject(new Error('Rust 核心响应超时（排队等待超时，该请求未执行）'));
  }, queueLimit);
  const run = () => {
    if (settled) return; // 排队已超时/已停止：跳过执行，队列继续
    started = true;
    clearTimeout(queueTimer);
    const c = ensureCore(ch, channel);
    if (!c) {
      const e = new Error(ch.brokenHint || 'no core');
      if (ch.brokenHint) e.coreExitKind = 'core_broken';
      settleReject(e); return p;
    }
    const wrappedOnEvent = onEvent || opts.idleMs ? ev => {
      if (opts.idleMs) armExec(opts.idleMs);
      if (onEvent) onEvent(ev);
    } : undefined;
    waiter = { resolve: settleResolve, reject: settleReject,
      timer: null, onEvent: wrappedOnEvent, proc: c };
    armExec(opts.idleMs ? Math.max(limit, opts.idleMs) : limit);
    ch.waiters.push(waiter);
    try {
      c.stdin.write(JSON.stringify(reqObj) + '\n', e => {
        if (e) { ch.waiters = ch.waiters.filter(w => w !== waiter); settleReject(e); }
      });
    } catch (e) {
      ch.waiters = ch.waiters.filter(w => w !== waiter);
      settleReject(e);
    }
    return p;
  };
  ch.chain = ch.chain.then(run, run).catch(() => {});
  return p;
}
// 响应顶层（及路由包装 body 层）的 workspace/path/cwd/hint/error
// 不露 \\?\ 前缀；文件 content、命令输出等用户内容原样不动。
function scrubBodyPaths(body) {
  for (const o of [body, body && body.body]) {
    if (!o || typeof o !== 'object' || Array.isArray(o)) continue;
    for (const k of ['workspace', 'path', 'cwd', 'hint', 'error'])
      if (typeof o[k] === 'string') o[k] = scrubVerbatimText(o[k]);
  }
  return body;
}
// 转发前规范化请求路径：files/exec 的 path/cwd 在 workspace 内转相对
// （旧 core 的 verbatim 比较问题，见 winpath 段）；其余 op 的
// path/cwd/workPath 只剥 verbatim 前缀。返回展示用原路径（剥前缀后），
// 响应 path/cwd 回显它而不是相对形式，前端导航/上级目录逻辑不变。
const REL_OPS = { 'files.list': 'path', 'files.read': 'path',
  'files.write': 'path', 'files.open': 'path', 'exec.run': 'cwd' };
function normalizeCorePayload(op, payload) {
  const display = {};
  const relKey = REL_OPS[op];
  const holders = [payload, payload && payload.body]
    .filter(o => o && typeof o === 'object' && !Array.isArray(o));
  for (const h of holders) {
    for (const k of ['path', 'cwd', 'workPath']) {
      if (typeof h[k] !== 'string' || !h[k]) continue;
      if (k === relKey) {
        display[k] = stripVerbatim(h[k]);
        h[k] = relativizeToWorkspace(h[k], workspaceRoot);
      } else h[k] = stripVerbatim(h[k]);
    }
  }
  // 缺省 path/cwd 不能留给旧 core 回退绝对 workspace（必被拒）：
  // 显式传 '.'（workspace 根），展示回显 workspaceRoot。
  if (op === 'files.list' && !holders.some(h => typeof h.path === 'string' && h.path)) {
    payload.path = '.'; display.path = workspaceRoot;
  }
  if (op === 'exec.run' && !holders.some(h => typeof h.cwd === 'string' && h.cwd)) {
    if (!payload.body || typeof payload.body !== 'object') payload.body = {};
    payload.body.cwd = '.'; display.cwd = workspaceRoot;
  }
  return display;
}
// 保留键：运行上下文只能由 sidecar 注入。新 core 的 ctx
// 读取只认顶层（ctx_str，body 同名字段不冒充）；本剥离
// 保留作旧 core 垫片（旧 core body 优先 pick，body 里塞
// 同名字段能冒充真值改判定），口径同 winpath 段。更深层
// 是用户数据（插件配置/状态镜像）原样不动。
const RESERVED_KEYS = ['op', 'dbPath', 'credPath', 'dataDir', 'appRoot',
  'workspace', 'codeVersion', 'coreVersion', 'shellVersion', 'nodePath'];
const isPlainObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
function stripReserved(obj) {
  if (isPlainObj(obj)) for (const k of RESERVED_KEYS) delete obj[k];
  return obj;
}
// core op 统一入口：附运行上下文；失败按 status/hint/reason 回，
// core 缺失/太旧明确 503 人话提示重装，绝不降级假装成功。
async function coreData(op, payload = {}, opts = {}) {
  // 转发前清洗（浅拷贝，不改调用方对象）：只剥保留键
  // （旧 core 垫片，见 stripReserved 段）。providers 尾号
  // 防伪、MCP 打码 env 拦截已迁 Rust core 把关
  // （policy::masked_mcp_env_hint / providers.upsert 不认
  // body.keyTail），sidecar 不再重复校验；旧 core 配新
  // sidecar 时这批守卫缺席（前端打码守卫仍在），发布须
  // core 与 sidecar 同批，勿只热更新 sidecar。
  const clean = isPlainObj(payload) ? { ...payload } : {};
  if (isPlainObj(clean.body)) clean.body = { ...clean.body };
  stripReserved(clean);
  stripReserved(clean.body);
  if (!coreBin()) {
    // 记忆/提示词/更新落地这批原走 callCoreOp：缺 core 与太旧同报
    // core_outdated（点名不支持什么），其余路由报 core_missing
    if (opts.outdatedWhat) return { status: 503, body: { ok: false, reason: 'core_outdated',
      hint: 'Rust 核心组件版本太旧或未就绪，不支持' + opts.outdatedWhat
        + '：请安装最新版忆链安装包后重试（热更新换不了核心组件，本版需重装一次）' } };
    return { status: 503, body: { ok: false, reason: 'core_missing',
      hint: 'Rust 核心组件未就绪，本地服务暂时用不了：请安装最新版忆链安装包后重试' } };
  }
  // ctx 最后展开：同名字段以 sidecar 真值为准，payload 盖不掉
  const ctx = { op, dbPath, credPath, dataDir, appRoot,
    workspace: workspaceRoot, codeVersion: VERSION,
    nodePath: process.execPath, tzOffsetMin: -new Date().getTimezoneOffset(),
    ...(process.env.MEMCHAIN_SHELL_VERSION
      ? { shellVersion: process.env.MEMCHAIN_SHELL_VERSION } : {}) };
  let r;
  try {
    r = await callCore({ ...clean, ...ctx }, opts.timeout, opts.onEvent, opts.channel, opts);
  } catch (e) {
    const reason = e.name === 'AbortError' ? 'aborted'
      : e.coreExitKind === 'dll_missing' ? 'core_dll_missing'
      : e.coreExitKind === 'entrypoint_missing' ? 'core_runtime_outdated'
      : e.coreExitKind === 'bad_image' ? 'core_bad_image'
      : e.coreExitKind === 'core_broken' ? 'core_broken'
      : /排队等待超时/.test(e.message) ? 'core_queue_timeout'
      : /响应超时/.test(e.message) ? 'core_timeout' : 'core_exited';
    // 已是人话诊断（缺 DLL/熔断等）原样回，不再套「响应异常」吓人前缀
    const human = e.coreExitKind && e.coreExitKind !== 'exited';
    return { status: 502, body: { ok: false, reason,
      hint: scrubVerbatimText(human ? e.message
        : 'Rust 核心响应异常：' + e.message) } };
  }
  if (!r.ok) {
    if (/未知 op/.test(r.error || '')) return { status: 503, body: { ok: false, reason: 'core_outdated',
      hint: 'Rust 核心版本太旧，不支持这批功能：请安装最新版忆链安装包（热更新换不了核心组件）' } };
    return { status: r.status || 500,
      body: { ok: false, hint: scrubVerbatimText(r.hint || r.error || '操作失败'),
        ...(r.reason ? { reason: r.reason } : {}),
        // 令牌轮换一次性 nonce 必须透传：丢掉它成员机
        // 算不出 proof，队长换 IP/改房间码后成员被拒
        // team_token_invalid 且无法自愈（四机模拟实测）
        ...(typeof r.rotationNonce === 'string' && r.rotationNonce
          ? { rotationNonce: r.rotationNonce } : {}) } };
  }
  return { status: 200, body: scrubBodyPaths(r) };
}
// 路由转发：core 路由 op 回 {httpStatus, body} 包装，剥壳原样回
// HTTP；数据 op 直接回响应体。返回最终响应体供调用方看 needRestart 等。
async function coreRoute(res, op, payload = {}, opts = {}) {
  const display = normalizeCorePayload(op, payload);
  const { status, body } = await coreData(op, payload, opts);
  const out = status === 200 && body && typeof body.httpStatus === 'number' && body.body
    ? body.body : body;
  if (out && typeof out === 'object' && !Array.isArray(out)) {
    // path/cwd 回显展示路径（普通绝对形式），workspace 以 sidecar 真值为准
    if (display.path !== undefined && 'path' in out) out.path = display.path;
    if (display.cwd !== undefined && 'cwd' in out) out.cwd = display.cwd;
    if ('workspace' in out) out.workspace = workspaceRoot;
  }
  json(res, status === 200 && out !== body ? body.httpStatus : status, out);
  return out;
}

// health 快答：壳看门狗每 3 秒探活、读超时只有 600ms（旧壳），
// 探活绝不能等 core 排队/DB 锁。专用 health 通道单飞刷新
// （10s 才判 core 进程真卡死并断代重拉），请求 350ms 内拿
// 不到新值就回上次真值缓存（版本/通道不回退、标 degraded
// 与陈旧毫秒，不假装新鲜）；无缓存的首探多等到 1.2s 立真值。
let lastHealthBody = null, lastHealthAt = 0, healthInflight = null;
let startupDone = false;
function refreshHealth() {
  if (healthInflight) return healthInflight;
  healthInflight = (async () => {
    const { status, body } = await coreData('app.health',
      { instance: process.env.MEMCHAIN_INSTANCE || '' },
      { timeout: 10000, channel: 'health' });
    if (status === 200 && body.body) {
      lastHealthBody = body.body;
      lastHealthAt = Date.now();
      return lastHealthBody;
    }
    return null;
  })().catch(() => null).finally(() => { healthInflight = null; });
  return healthInflight;
}
const delayMs = ms => new Promise(r => setTimeout(r, ms));
async function healthBodyFast() {
  const base = { ok: true, app: 'memchain', pid: process.pid,
    instance: process.env.MEMCHAIN_INSTANCE || '',
    workspace: workspaceRoot };
  if (!startupDone)
    return { ...base, version: VERSION, codeVersion: VERSION, coreVersion: null,
      kernelName: KERNEL_NAME, kernelVersion: null,
      coreMismatch: true,
      dbRecovered: null, updateSource: null, channel: null,
      mail: null, degraded: true, starting: true, core: !!coreBin() };
  if (!coreBin())
    return { ...base, version: VERSION, codeVersion: VERSION, coreVersion: null,
      kernelName: KERNEL_NAME, kernelVersion: null,
      coreMismatch: true,
      dbRecovered: null, updateSource: null, channel: null,
      mail: null, degraded: true, core: false };
  const refresh = refreshHealth();
  let fresh = await Promise.race([refresh, delayMs(350).then(() => null)]);
  if (!fresh && !lastHealthBody)
    fresh = await Promise.race([refresh, delayMs(850).then(() => null)]);
  if (fresh)
    return { ...fresh, ...base, core: true,
      kernelName: fresh.kernelName || KERNEL_NAME,
      kernelVersion: fresh.kernelVersion || fresh.coreVersion || null,
      coreVersion: fresh.coreVersion || null,
      coreMismatch: fresh.coreVersion !== VERSION };
  if (lastHealthBody) {
    const proc = channels.health.proc;
    return { ...lastHealthBody, ...base, degraded: true,
      kernelName: lastHealthBody.kernelName || KERNEL_NAME,
      kernelVersion: lastHealthBody.kernelVersion
        || lastHealthBody.coreVersion || null,
      coreVersion: lastHealthBody.coreVersion || null,
      coreMismatch: lastHealthBody.coreVersion !== VERSION,
      healthStaleMs: Date.now() - lastHealthAt,
      core: !!(proc && !proc.killed) };
  }
  return { ...base, version: VERSION, codeVersion: VERSION, coreVersion: null,
      kernelName: KERNEL_NAME, kernelVersion: null,
    coreMismatch: true,
    dbRecovered: null, updateSource: null, channel: null,
    mail: null, degraded: true, core: true };
}

function killAllCores() {
  // 退出/重启前先杀全部 core 子进程：忙碌 core 不读 stdin
  // EOF，留孤儿会与新 sidecar 的 core 抢 DB/端口/快照
  for (const ch of Object.values(channels)) {
    if (ch.proc) ch.proc.__mcIntentional = true;
    try { ch.proc?.kill(); } catch {}
    ch.proc = null;
  }
}
function restartSelf() {
  // 热更新不打断生成：有在途生成时只记待重启，最后一轮
  // 生成结束由 endGeneration 触发真重启（前端届时靠
  // health 版本变化/更新轮询自动 reload 进新版）。
  if (activeGenerations > 0) {
    pendingRestart = true;
    console.log(`更新已落地，${activeGenerations} 路生成中，延迟重启不打断`);
    return;
  }
  killAllCores();
  // 壳监管模式：直接退出，由壳看门狗拉起新版（避免自重启进程与壳监管冲突/双进程占端口）
  if (process.env.MEMCHAIN_SUPERVISED === '1') { setTimeout(() => process.exit(75), 300); return; }
  const target = dunce(fileURLToPath(import.meta.url));
  const wrapper = "setTimeout(()=>{require('child_process').spawn(process.execPath,"
    + "[process.argv[1]],{detached:true,stdio:'ignore',env:process.env}).unref()},900)";
  const child = spawn(process.execPath, ['-e', wrapper, target],
    { detached: true, stdio: 'ignore', env: process.env, cwd: process.cwd() });
  child.unref();
  setTimeout(() => process.exit(0), 300);
}

// ---------- 热更新自动轮（逻辑在 core update.tick，这里只定时） ----------
let tickBusy = false, tickQueued = false, manualUpdateBusy = false;
async function runUpdateTick() {
  // 已落地待重启：不再跑新一轮抓取/落地，等生成结束重启
  if (pendingRestart) return 30000;
  if (tickBusy || manualUpdateBusy) { tickQueued = true; return null; }
  tickBusy = true;
  try {
    const { status, body } = await coreData('update.tick', {}, { timeout: 480000, channel: 'update' });
    const out = status === 200 && body.body ? body.body : null;
    if (!out) { console.log('memchain auto-update failed:', body.hint || status); return null; }
    for (const line of out.logs || []) console.log(line);
    if (out.needRestart) restartSelf();
    return out.nextDelayMs;
  } finally {
    tickBusy = false;
    if (tickQueued && !manualUpdateBusy) { tickQueued = false; setImmediate(() => runUpdateTick()); }
  }
}
// 手动更新/回滚：并发手动撞车明确 409（一成一忙，不排队等重启
// 把请求掐断）；自动轮在跑时等它结束再落地（原口径自动轮抓取
// 阶段不挡手动、落地阶段靠 core 并发门，这里等整轮更稳）。
async function manualUpdateRoute(res, op, payload, opts) {
  if (manualUpdateBusy)
    return json(res, 409, { ok: false, hint: '已有更新正在进行，请稍候再试' });
  manualUpdateBusy = true;
  for (let waited = 0; tickBusy && waited < 120000; waited += 100)
    await new Promise(r => setTimeout(r, 100));
  if (tickBusy) {
    manualUpdateBusy = false;
    return json(res, 409, { ok: false, hint: '已有更新正在进行，请稍候再试' });
  }
  try {
    return await coreRoute(res, op, payload, opts);
  } finally {
    manualUpdateBusy = false;
    if (tickQueued) { tickQueued = false; setImmediate(() => runUpdateTick()); }
  }
}
// 可重排定时器：通道切换（stable→debug）必须立刻按新间隔
// 跑，旧版一次性 setTimeout 链睡满 30 分钟、补跑返回值被
// 丢弃，界面显示调试通道实际 20+ 分钟无 tick（0.4.27 实机）
let updateTimer = null, updateLoopOn = false;
function scheduleUpdateTick(delayMs) {
  if (!updateLoopOn) return;
  clearTimeout(updateTimer);
  updateTimer = setTimeout(async () => {
    const next = await runUpdateTick().catch(() => null);
    scheduleUpdateTick(next > 0 ? next : 10000);
  }, Math.max(0, delayMs));
}
function startUpdateLoop(initialDelayMs, disabled) {
  if (disabled) return;
  updateLoopOn = true;
  scheduleUpdateTick(initialDelayMs);
}

// [friends:start] 好友系统传输层（0.4.70 Avery 游戏式好友）
// 申请→对方弹窗确认→同意双向好友→局域网私信。放 sidecar
// 是因为热更新包含 sidecar/server.mjs，装 0.4.63 的机器
// 热更新即可用，不等 core 安装包；后续随 JS 清零迁 Rust
// core（协议字段不变）。状态落 data/team-friends.json
// （申请/好友/私信历史保留，重启不丢），原子写 tmp+rename。
// 身份：peerId 优先用前端传的发现 id（discover self），与
// 附近发现/好友在线判定同套 id；发现不可用时用本机持久 id。
// 防骚扰：申请同 peer 去重、上限、按 IP 限流；同意通知只认
// 我发过申请的 peer（防冒名塞好友）；私信只收已同意好友。
const friendsFile = join(dataDir, 'team-friends.json');
let friendState = null;
function loadFriendState() {
  if (friendState) return friendState;
  let raw = {};
  try { raw = JSON.parse(readFileSync(friendsFile, 'utf8')); } catch { raw = {}; }
  const arr = v => (Array.isArray(v) ? v : []);
  friendState = {
    selfId: typeof raw.selfId === 'string' && raw.selfId
      ? raw.selfId
      : `peer-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`,
    friends: arr(raw.friends).filter(f => f && typeof f.peerId === 'string'),
    requestsIn: arr(raw.requestsIn).filter(r => r && typeof r.fromPeerId === 'string'),
    requestsOut: arr(raw.requestsOut).filter(r => r && typeof r.toPeerId === 'string'),
    dms: raw.dms && typeof raw.dms === 'object' && !Array.isArray(raw.dms)
      ? raw.dms : {},
  };
  return friendState;
}
function saveFriendState() {
  try {
    const tmp = `${friendsFile}.tmp`;
    writeFileSync(tmp, JSON.stringify(loadFriendState()));
    renameSync(tmp, friendsFile);
  } catch (e) {
    console.error('好友状态保存失败（本会话内存仍生效）：', e.message);
  }
}
// 片段级检查点本地落盘（0.7.21 组队路）：sessionId -> 最新
// 片段（goal/已证/死路/活意图/下一步/token），同步原子写
// tmp+rename，每段落盘后进程崩了也能从最新片段恢复，
// 禁整轮重开/重新清点。core 路片段在 Rust kv 同口径。
const resumeCheckpointFile = join(dataDir, 'resume-checkpoints.json');
function loadResumeCheckpoint(sessionId) {
  if (!sessionId) return null;
  try {
    const raw = JSON.parse(readFileSync(resumeCheckpointFile, 'utf8'));
    const cp = raw && typeof raw === 'object' ? raw[String(sessionId)] : null;
    return cp && typeof cp === 'object' && cp.goal ? cp : null;
  } catch { return null; }
}
function saveResumeCheckpoint(sessionId, cp) {
  if (!sessionId || !cp) return false;
  try {
    let raw = {};
    try { raw = JSON.parse(readFileSync(resumeCheckpointFile, 'utf8')); }
    catch { raw = {}; }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) raw = {};
    raw[String(sessionId)] = cp;
    const tmp = `${resumeCheckpointFile}.tmp`;
    writeFileSync(tmp, JSON.stringify(raw));
    renameSync(tmp, resumeCheckpointFile);
    return true;
  } catch (e) {
    console.error('片段检查点落盘失败：', e.message);
    return false;
  }
}
const friendPeerIdOk = v => typeof v === 'string'
  && /^[A-Za-z0-9_-]{4,80}$/.test(v);
const friendName = v => String(v || '').replace(/[\u0000-\u001f\u007f]/g, '')
  .trim().slice(0, 32) || '队友';
const friendPort = v => {
  const n = Math.trunc(+v);
  return n >= 1 && n <= 65535 ? n : 17890;
};
// 目标地址只许局域网（同直邀 is_lan_url 口径）：防好友发送
// 被当 SSRF 跳板打公网。回环放行（同机双实例模拟）。
function friendLanUrl(v) {
  let u;
  try { u = new URL(String(v || '')); } catch { return null; }
  if (u.protocol !== 'http:') return null;
  const host = u.hostname.toLowerCase();
  const o = parseIpv4(host);
  const lan = host === 'localhost' || host === '::1'
    || host.endsWith('.local')
    || (!!o && (o[0] === 10 || o[0] === 127
      || (o[0] === 172 && o[1] >= 16 && o[1] <= 31)
      || (o[0] === 192 && o[1] === 168)
      || (o[0] === 169 && o[1] === 254)));
  if (!lan) return null;
  return `http://${host.includes(':') ? `[${host}]` : host}:${friendPort(u.port || 17890)}`;
}
const friendRate = new Map(); // ip|kind -> [at...]
function friendRateOk(ip, kind, max) {
  const key = `${ip}|${kind}`;
  const now = Date.now();
  const list = (friendRate.get(key) || []).filter(at => now - at < 60_000);
  if (list.length >= max) { friendRate.set(key, list); return false; }
  list.push(now);
  friendRate.set(key, list);
  return true;
}
async function friendDeliver(toUrl, path, payload) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    const r = await fetch(`${toUrl}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-memchain-client': '1' },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
    let body = {};
    try { body = await r.json(); } catch { body = {}; }
    if (!r.ok || body.ok === false) {
      const e = new Error(body.hint
        || (r.status === 404
          ? '对方忆链版本太旧，还不支持好友申请/私信，让他更新到最新版再试'
          : `对方忆链没收下（HTTP ${r.status}），确认对方已打开忆链、连同一 WiFi 后重试`));
      e.status = 502;
      throw e;
    }
    return body;
  } catch (e) {
    if (e.status) throw e;
    const err = new Error('连不上对方忆链：确认对方已打开忆链、和你连同一 WiFi，'
      + '地址没变（换了 WiFi 地址会变，从附近列表重新发）');
    err.status = 502;
    throw err;
  } finally { clearTimeout(timer); }
}
function friendSelfId(claimed) {
  const st = loadFriendState();
  if (friendPeerIdOk(claimed) && claimed !== st.selfId) {
    st.selfId = claimed;
    saveFriendState();
  }
  return st.selfId;
}
function friendUpsert(peerId, name, address) {
  const st = loadFriendState();
  const hit = st.friends.find(f => f.peerId === peerId);
  if (hit) {
    if (name) hit.name = name;
    if (address) hit.address = address;
    return hit;
  }
  const f = { peerId, name: name || '队友', address: address || '', at: Date.now() };
  st.friends.push(f);
  return f;
}
// 本机接口（只限本机，LAN 门禁不放行）+ 局域网收件接口。
// 命中回 true；坏 JSON 上抛外层 catch 回人话。
async function friendRoute(req, res, path, method, url) {
  const st = loadFriendState();
  const remoteIp = String(req.socket.remoteAddress || '')
    .replace(/^::ffff:/i, '');
  const local = isLoopbackRemote(req.socket.remoteAddress);
  if (method === 'GET' && path === '/api/team/friends-state' && local) {
    const peerId = url.searchParams.get('peerId') || '';
    const unread = {};
    const lastDm = {};
    for (const [pid, list] of Object.entries(st.dms)) {
      if (!Array.isArray(list)) continue;
      const n = list.filter(m => m && m.from === 'peer' && !m.read).length;
      if (n) unread[pid] = n;
      const last = list[list.length - 1];
      if (last) lastDm[pid] = { text: last.text, at: last.at, from: last.from };
    }
    json(res, 200, {
      ok: true, selfId: st.selfId, friends: st.friends,
      requestsIn: st.requestsIn, requestsOut: st.requestsOut,
      unread, lastDm,
      ...(peerId ? { dms: Array.isArray(st.dms[peerId]) ? st.dms[peerId] : [] } : {}),
    });
    return true;
  }
  if (method !== 'POST') return false;
  const FRIEND_PATHS = [
    '/api/team/friend-request', '/api/team/friend-accepted',
    '/api/team/friend-declined', '/api/team/friend-dm',
    '/api/team/friend-request-send', '/api/team/friend-request-decide',
    '/api/team/friend-dm-send', '/api/team/friend-dm-read',
    '/api/team/friend-remove',
  ];
  if (!FRIEND_PATHS.includes(path)) return false;
  const b = await bodyJson(req, 65536);
  // ---- 局域网收件 ----
  if (path === '/api/team/friend-request') {
    if (!friendRateOk(remoteIp, 'req', 10))
      return json(res, 429, { ok: false, hint: '好友申请太频繁，稍后再试' }), true;
    if (!friendPeerIdOk(b.fromPeerId))
      return json(res, 400, { ok: false, hint: '好友申请身份不对，已拒绝' }), true;
    if (b.fromPeerId === st.selfId)
      return json(res, 400, { ok: false, hint: '不能加自己为好友' }), true;
    const address = friendLanUrl(`http://${remoteIp}:${friendPort(b.port)}`)
      || '';
    if (st.friends.some(f => f.peerId === b.fromPeerId)) {
      friendUpsert(b.fromPeerId, friendName(b.fromName), address);
      saveFriendState();
      return json(res, 200, { ok: true, already: true }), true;
    }
    // 我也向他发过申请：双方互加直接成好友（游戏式互加）
    const mutual = st.requestsOut.findIndex(r => r.toPeerId === b.fromPeerId);
    if (mutual >= 0) {
      st.requestsOut.splice(mutual, 1);
      friendUpsert(b.fromPeerId, friendName(b.fromName), address);
      saveFriendState();
      return json(res, 200, { ok: true, mutual: true }), true;
    }
    const hit = st.requestsIn.find(r => r.fromPeerId === b.fromPeerId);
    if (hit) {
      hit.fromName = friendName(b.fromName);
      hit.address = address || hit.address;
      hit.at = Date.now();
    } else {
      if (st.requestsIn.length >= 50) st.requestsIn.shift();
      st.requestsIn.push({
        id: `freq-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
        fromPeerId: b.fromPeerId, fromName: friendName(b.fromName),
        address, at: Date.now(),
      });
    }
    saveFriendState();
    return json(res, 200, { ok: true }), true;
  }
  if (path === '/api/team/friend-accepted'
      || path === '/api/team/friend-declined') {
    if (!friendPeerIdOk(b.fromPeerId))
      return json(res, 400, { ok: false, hint: '好友回执身份不对，已拒绝' }), true;
    const idx = st.requestsOut.findIndex(r => r.toPeerId === b.fromPeerId);
    if (idx < 0)
      return json(res, 403, { ok: false,
        hint: '没有向这位发过好友申请，回执已忽略' }), true;
    const [out] = st.requestsOut.splice(idx, 1);
    if (path === '/api/team/friend-accepted') {
      const address = friendLanUrl(
        `http://${remoteIp}:${friendPort(b.port)}`) || out.address;
      friendUpsert(b.fromPeerId, friendName(b.fromName), address);
    }
    saveFriendState();
    return json(res, 200, { ok: true }), true;
  }
  if (path === '/api/team/friend-dm') {
    if (!friendRateOk(remoteIp, 'dm', 60))
      return json(res, 429, { ok: false, hint: '私信太频繁，稍后再发' }), true;
    const text = String(b.text || '').trim().slice(0, 2000);
    if (!text)
      return json(res, 400, { ok: false, hint: '私信内容为空' }), true;
    const friend = st.friends.find(f => f.peerId === b.fromPeerId);
    if (!friend)
      return json(res, 403, { ok: false,
        hint: '还不是好友，先加好友对方同意后才能私信' }), true;
    const address = friendLanUrl(`http://${remoteIp}:${friendPort(b.port)}`);
    if (address) friend.address = address;
    if (b.fromName) friend.name = friendName(b.fromName);
    const list = Array.isArray(st.dms[friend.peerId])
      ? st.dms[friend.peerId] : (st.dms[friend.peerId] = []);
    list.push({
      id: `dm-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
      from: 'peer', text, at: Date.now(), read: false,
    });
    if (list.length > 500) list.splice(0, list.length - 500);
    saveFriendState();
    return json(res, 200, { ok: true }), true;
  }
  // ---- 本机操作（LAN 门禁已挡非本机，这里再确认） ----
  if (!local)
    return json(res, 403, { ok: false, hint: '好友操作只能在本机进行' }), true;
  if (path === '/api/team/friend-request-send') {
    const toUrl = friendLanUrl(b.toUrl);
    if (!toUrl)
      return json(res, 400, { ok: false,
        hint: '好友地址不对（应为局域网地址，如 http://192.168.1.8:17890）' }), true;
    const myId = friendSelfId(b.myPeerId);
    const toPeerId = friendPeerIdOk(b.toPeerId) ? b.toPeerId : '';
    if (toPeerId && toPeerId === myId)
      return json(res, 400, { ok: false, hint: '不能加自己为好友' }), true;
    if (toPeerId && st.friends.some(f => f.peerId === toPeerId))
      return json(res, 200, { ok: true, already: true }), true;
    const out = await friendDeliver(toUrl, '/api/team/friend-request', {
      fromPeerId: myId, fromName: friendName(b.fromName), port,
    });
    if (out.already || out.mutual) {
      if (toPeerId) friendUpsert(toPeerId, friendName(b.toName), toUrl);
      st.requestsOut = st.requestsOut.filter(r => r.toPeerId !== toPeerId);
      saveFriendState();
      return json(res, 200, { ok: true, already: !!out.already,
        mutual: !!out.mutual }), true;
    }
    if (toPeerId && !st.requestsOut.some(r => r.toPeerId === toPeerId)) {
      st.requestsOut.push({
        toPeerId, toName: friendName(b.toName), address: toUrl,
        at: Date.now(),
      });
      saveFriendState();
    }
    return json(res, 200, { ok: true, pending: true }), true;
  }
  if (path === '/api/team/friend-request-decide') {
    const idx = st.requestsIn.findIndex(r => r.id === b.id);
    if (idx < 0)
      return json(res, 404, { ok: false,
        hint: '这条好友申请已处理或已过期，刷新好友面板再看' }), true;
    const [reqIn] = st.requestsIn.splice(idx, 1);
    const myId = friendSelfId(b.myPeerId);
    let warn = '';
    if (b.accept) {
      friendUpsert(reqIn.fromPeerId, reqIn.fromName, reqIn.address);
    }
    saveFriendState();
    if (reqIn.address) {
      try {
        await friendDeliver(reqIn.address,
          b.accept ? '/api/team/friend-accepted' : '/api/team/friend-declined',
          { fromPeerId: myId, fromName: friendName(b.myName), port });
      } catch (e) {
        warn = b.accept
          ? `已同意，但没通知到对方（${e.message}）。对方那边可能还显示等待同意，让他重新发一次申请或从附近再加你。`
          : '';
      }
    } else if (b.accept) {
      warn = '已同意，但没记到对方地址，没法通知对方；让对方从附近列表再加你一次即可互通。';
    }
    return json(res, 200, { ok: true, accepted: !!b.accept,
      peerId: reqIn.fromPeerId, name: reqIn.fromName,
      address: reqIn.address, ...(warn ? { warn } : {}) }), true;
  }
  if (path === '/api/team/friend-dm-send') {
    const text = String(b.text || '').trim().slice(0, 2000);
    if (!text)
      return json(res, 400, { ok: false, hint: '私信内容为空' }), true;
    const friend = st.friends.find(f => f.peerId === b.peerId);
    if (!friend)
      return json(res, 403, { ok: false,
        hint: '还不是好友（或好友记录已删），先加好友对方同意后才能私信' }), true;
    const toUrl = friendLanUrl(b.address) || friendLanUrl(friend.address);
    if (!toUrl)
      return json(res, 400, { ok: false,
        hint: '没记到这位好友的局域网地址：让他打开忆链连同一 WiFi，从附近列表刷新后再发' }), true;
    const myId = friendSelfId(b.myPeerId);
    await friendDeliver(toUrl, '/api/team/friend-dm', {
      fromPeerId: myId, fromName: friendName(b.fromName), text, port,
    });
    friend.address = toUrl;
    const list = Array.isArray(st.dms[friend.peerId])
      ? st.dms[friend.peerId] : (st.dms[friend.peerId] = []);
    const msg = {
      id: `dm-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
      from: 'me', text, at: Date.now(), read: true,
    };
    list.push(msg);
    if (list.length > 500) list.splice(0, list.length - 500);
    saveFriendState();
    return json(res, 200, { ok: true, msg }), true;
  }
  if (path === '/api/team/friend-dm-read') {
    const list = st.dms[b.peerId];
    if (Array.isArray(list)) {
      for (const m of list) if (m && m.from === 'peer') m.read = true;
      saveFriendState();
    }
    return json(res, 200, { ok: true }), true;
  }
  if (path === '/api/team/friend-remove') {
    st.friends = st.friends.filter(f => f.peerId !== b.peerId);
    st.requestsOut = st.requestsOut.filter(r => r.toPeerId !== b.peerId);
    saveFriendState();
    return json(res, 200, { ok: true }), true;
  }
  return false;
}
// [friends:end]

// [model-relay:start] 队长分配模型中转（0.4.71 Avery「队友
// 没有模型配置，我可以指定分配模型给他们用」）。队长选自己
// 已配置的提供商+模型分配给队友：授权令牌直达队友机（不走
// 房间事件流，全房可见会泄令牌），队友顶部青色弹窗确认后，
// 其对话经队长机中转调用——密钥只留在队长机 credentials，
// 队友机只存中转令牌与模型名，绝不下发密钥。队长可撤销/
// 更换，撤销后中转直拒明示失效；用量记队长侧。放 sidecar
// 同好友系统口径：热更新含 sidecar，0.4.63 机器热更新即用，
// 后续迁 Rust core 协议不变。状态 data/team-model-relay.json
// 原子写。安全：仅房内成员（队长端界面只对房间成员发起+
// 授权绑定 roomCode/memberId）、令牌 sha256 存队长侧、按 IP
// 限流+单授权并发上限、目标只许局域网、队长离线明示。
// 隐私：中转不带队友 sessionId/scope，队长 core 以
// useMemory=false 调用，队长记忆不注入队友回复、队友对话
// 不落队长库（只记用量计数）。
const relayFile = join(dataDir, 'team-model-relay.json');
let relayState = null;
function loadRelayState() {
  if (relayState) return relayState;
  let raw = {};
  try { raw = JSON.parse(readFileSync(relayFile, 'utf8')); } catch { raw = {}; }
  const arr = v => (Array.isArray(v) ? v : []);
  relayState = {
    grants: arr(raw.grants).filter(g => g && typeof g.id === 'string'),
    incoming: arr(raw.incoming).filter(g => g && typeof g.id === 'string'),
    superRequests: arr(raw.superRequests).filter(g => g && typeof g.id === 'string'),
    superOutgoing: arr(raw.superOutgoing).filter(g => g && typeof g.id === 'string'),
  };
  return relayState;
}
function saveRelayState() {
  try {
    const tmp = `${relayFile}.tmp`;
    writeFileSync(tmp, JSON.stringify(loadRelayState()));
    renameSync(tmp, relayFile);
  } catch (e) {
    console.error('模型中转状态保存失败（本会话内存仍生效）：', e.message);
  }
}
const relayHash = token => createHash('sha256')
  .update(String(token || '')).digest('hex');
const relayTokenOk = (grant, token) => {
  if (!grant || typeof token !== 'string' || token.length < 32) return false;
  const a = Buffer.from(relayHash(token));
  const b = Buffer.from(String(grant.tokenHash || ''));
  return a.length === b.length && timingSafeEqual(a, b);
};
const relayName = (v, dflt) => String(v || '')
  .replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 80) || dflt;
const relayPublicGrant = g => ({
  id: g.id, roomCode: g.roomCode, memberId: g.memberId,
  memberName: g.memberName, providerName: g.providerName,
  model: g.model, status: g.status, usage: g.usage,
  createdAt: g.createdAt, acceptedAt: g.acceptedAt || 0,
  kind: g.kind || 'relay',
  models: Array.isArray(g.models) ? g.models : [],
  revokedModels: Array.isArray(g.revokedModels)
    ? g.revokedModels : [],
  sessionId: g.sessionId || '', sessionTitle: g.sessionTitle || '',
});
const relayPublicIncoming = g => ({
  id: g.id, roomCode: g.roomCode, captainName: g.captainName,
  providerName: g.providerName, model: g.model,
  status: g.status, at: g.at, kind: g.kind || 'relay',
  memberName: g.memberName || '', sessionId: g.sessionId || '',
  sessionTitle: g.sessionTitle || '',
  requestId: g.requestId || g.id, slot: g.slot || '',
  memberId: g.memberId || '',
});
// 超级申请/发出记录公开形：私钥绝不下发前端（房间密封
// 授权靠它解密，只存本机 relay 状态文件，同令牌口径）
const superPublicRequest = r => ({
  id: r.id, roomCode: r.roomCode, captainName: r.captainName,
  requesterId: r.requesterId || '', sessionId: r.sessionId,
  sessionTitle: r.sessionTitle, status: r.status, at: r.at,
  models: Array.isArray(r.models) ? r.models : [],
  via: r.via || 'direct',
});
const superPublicOutgoing = r => ({
  id: r.id, roomCode: r.roomCode, memberId: r.memberId,
  memberName: r.memberName, sessionId: r.sessionId,
  sessionTitle: r.sessionTitle, status: r.status,
  model: r.model || '', at: r.at,
  models: Array.isArray(r.models) ? r.models : [],
  grantedModels: Array.isArray(r.grantedModels)
    ? r.grantedModels : [],
  via: r.via || 'direct',
});
// ---- 进房申请全部模型（2026-12-28 Avery 新规则）----
// 不用 IP 添加、不用先加好友：只要在同一房间，队长在超级
// 面板按队友看到其 profile 上报的全部模型，一键申请全部
// （或勾选子集）。申请经房间事件（super-request）传输，
// 地址解析失败不再阻断；直发只作加速。成员同意后授权
// 全部所选模型：grant 多模型、队长侧每模型一路 slot 并行
// 勾选，中转调用带 modelSlot，队友机按授权列表校验，
// 密钥不出队友机。授权令牌绝不明文进房间事件（全房可见）：
// 申请带队长临时 X25519 公钥，同意回执（super-response）
// 用它密封令牌+地址+模型清单，只有申请者私钥能解。
const SUPER_MAX_MODELS = 60;
const superSlotOk = v => {
  const slot = String(v || '')
    .replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 160);
  if (!slot || !slot.includes(' / ')) return '';
  if (slot.startsWith('team-super / ')
    || slot.startsWith('team-relay / ')) return '';
  const [providerId, ...rest] = slot.split(' / ');
  if (!providerId.trim() || !rest.join(' / ').trim()) return '';
  return slot;
};
// 模型清单清洗（白名单形状）：字符串 slot 或对象，借来的
// 中转/超级槽位不是本机模型一律剔除，去重封顶 60
function sanitizeSuperModels(v) {
  const out = []; const seen = new Set();
  for (const item of (Array.isArray(v) ? v : [])) {
    let slot = ''; let providerName = '';
    if (typeof item === 'string') slot = superSlotOk(item);
    else if (item && typeof item === 'object') {
      slot = superSlotOk(item.slot
        || (item.providerId && item.model
          ? `${item.providerId} / ${item.model}` : ''));
      providerName = relayName(item.providerName, '');
    }
    if (!slot || seen.has(slot)) continue;
    seen.add(slot);
    const at = slot.indexOf(' / ');
    out.push({ slot, providerId: slot.slice(0, at),
      providerName: providerName || slot.slice(0, at),
      model: slot.slice(at + 3) });
    if (out.length >= SUPER_MAX_MODELS) break;
  }
  return out;
}
const sanitizeRequestedSlots = v =>
  sanitizeSuperModels(v).map(m => m.slot);
function superKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  const pubJwk = publicKey.export({ format: 'jwk' });
  const privJwk = privateKey.export({ format: 'jwk' });
  return { publicKey: pubJwk.x, privateKeyJwk: privJwk };
}
const superPubKeyObj = rawB64 => {
  const x = String(rawB64 || '').trim();
  if (!/^[A-Za-z0-9_-]{40,60}$/.test(x)) return null;
  try {
    return createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x },
      format: 'jwk' });
  } catch { return null; }
};
function superSeal(recipientPublicKey, requestId, payload) {
  const recipient = superPubKeyObj(recipientPublicKey);
  if (!recipient) return null;
  const eph = generateKeyPairSync('x25519');
  const shared = diffieHellman(
    { privateKey: eph.privateKey, publicKey: recipient });
  const key = Buffer.from(hkdfSync('sha256', shared,
    Buffer.from(String(requestId)), 'memchain-super-grant-v1', 32));
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([
    cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { epk: eph.publicKey.export({ format: 'jwk' }).x,
    iv: iv.toString('base64url'),
    ct: Buffer.concat([ct, tag]).toString('base64url') };
}
function superUnseal(privateKeyJwk, requestId, sealed) {
  try {
    if (!privateKeyJwk || !sealed) return null;
    const priv = createPrivateKey(
      { key: privateKeyJwk, format: 'jwk' });
    const ephPub = superPubKeyObj(sealed.epk);
    if (!ephPub) return null;
    const shared = diffieHellman(
      { privateKey: priv, publicKey: ephPub });
    const key = Buffer.from(hkdfSync('sha256', shared,
      Buffer.from(String(requestId)), 'memchain-super-grant-v1', 32));
    const raw = Buffer.from(String(sealed.ct || ''), 'base64url');
    if (raw.length < 17) return null;
    const decipher = createDecipheriv('aes-256-gcm', key,
      Buffer.from(String(sealed.iv || ''), 'base64url'));
    decipher.setAuthTag(raw.subarray(raw.length - 16));
    const plain = Buffer.concat([
      decipher.update(raw.subarray(0, raw.length - 16)),
      decipher.final()]);
    return JSON.parse(plain.toString('utf8'));
  } catch { return null; }
}
// 超级申请落账（直发与房间事件共用）：同 id 已定局不复活
// （拒绝后旧事件重放/直发重试不重新弹窗，再申请用新 id）
function applySuperRequest(st, r) {
  const existing = st.superRequests.find(x => x.id === r.id);
  if (existing) {
    if (existing.status === 'pending') Object.assign(existing, r,
      { status: 'pending', at: existing.at });
    return existing;
  }
  st.superRequests.push(r);
  if (st.superRequests.length > 30)
    st.superRequests.splice(0, st.superRequests.length - 30);
  return r;
}
// 授权落账（申请者侧）：每模型一条 incoming（一路 slot），
// 模型必须在申请清单内（申请清单为空=申请全部时以授权
// 清单为准），清单外模型名一律剔除防伪造扩权
function applySuperGrant(st, out, { token, memberUrl, models }) {
  let list = sanitizeSuperModels(models);
  if (Array.isArray(out.models) && out.models.length)
    list = list.filter(m => out.models.includes(m.slot));
  if (!list.length || !token || token.length < 32) return [];
  st.incoming = st.incoming.filter(g =>
    !(g.kind === 'super' && (g.requestId || g.id) === out.id));
  const created = list.map((m, i) => ({
    id: `${out.id}~${i}`, requestId: out.id,
    roomCode: out.roomCode, captainName: out.memberName,
    captainUrl: memberUrl || '', providerName: m.providerName,
    model: m.model, slot: m.slot, token, status: 'accepted',
    at: Date.now(), kind: 'super', memberName: out.memberName,
    memberId: out.memberId, sessionId: out.sessionId,
    sessionTitle: out.sessionTitle,
  }));
  st.incoming.push(...created);
  out.status = 'accepted';
  out.grantedModels = list.map(m => m.slot);
  out.model = list[0].model;
  return created;
}
function syncSuperOutgoing(st, requestId) {
  const out = st.superOutgoing.find(r => r.id === requestId);
  if (!out) return;
  const alive = st.incoming.filter(g => g.kind === 'super'
    && (g.requestId || g.id) === requestId && g.status === 'accepted');
  out.grantedModels = alive.map(g => g.slot).filter(Boolean);
  if (alive.length) {
    out.status = 'accepted';
    out.model = alive[0].model || out.model || '';
  } else if (out.status === 'accepted') {
    out.status = 'declined'; // 全部撤销/被撤：可再申请
    out.model = '';
  }
}
// 撤销落账（单模型或整队友）：fromId 有值时必须对上对方
// memberId（房间事件发送者由 core 成员令牌鉴权，冒名撤销
// 不生效）；直发通知已验令牌哈希时 fromId 传 null。
function applySuperRevoke(st, { requestId, modelSlot = '', fromId = null }) {
  const slot = superSlotOk(modelSlot);
  let known = false;
  const grant = st.grants.find(g => g.id === requestId
    && g.kind === 'super');
  if (grant && (fromId === null
    || (grant.requesterId || grant.memberId) === fromId)) {
    known = true;
    if (slot) {
      grant.revokedModels = [...new Set(
        [...(grant.revokedModels || []), slot])];
      const all = sanitizeSuperModels(grant.models || []);
      if (all.length && all.every(
        m => grant.revokedModels.includes(m.slot)))
        grant.status = 'revoked';
    } else {
      grant.status = 'revoked';
      grant.revokedModels = sanitizeSuperModels(grant.models || [])
        .map(m => m.slot);
    }
    if (grant.status === 'revoked') {
      const req = st.superRequests.find(r => r.id === requestId);
      if (req && req.status === 'accepted') req.status = 'declined';
    }
  }
  const incs = st.incoming.filter(g => g.kind === 'super'
    && (g.requestId || g.id) === requestId
    && (fromId === null || g.memberId === fromId
      || (!g.memberId && fromId !== null)));
  for (const inc of incs) {
    if (!slot || inc.slot === slot) {
      inc.status = 'revoked'; known = true;
    }
  }
  if (incs.length) syncSuperOutgoing(st, requestId);
  return known;
}
const relayInflight = new Map(); // grantId -> 并发数
async function relayDeliver(toUrl, path, payload, timeoutMs = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(`${toUrl}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-memchain-client': '1' },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
    let body = {};
    try { body = await r.json(); } catch { body = {}; }
    if (!r.ok || body.ok === false) {
      const e = new Error(body.hint
        || (r.status === 404
          ? '对方忆链版本太旧，还不支持队长分配模型，让他更新到最新版再试'
          : `对方忆链没收下（HTTP ${r.status}），确认对方已打开忆链、连同一 WiFi 后重试`));
      e.status = 502;
      throw e;
    }
    return body;
  } catch (e) {
    if (e.status) throw e;
    const err = new Error('连不上对方忆链：确认对方已打开忆链、和你连同一 WiFi，'
      + '地址没变（换了 WiFi 地址会变，从附近列表重新认准）');
    err.status = 502;
    throw err;
  } finally { clearTimeout(timer); }
}
// 推理等级五档白名单（中转/超级智能体路共用）：五档原样
// 透传给 core 按厂商映射，不再只放行 low/high 压掉极低/
// 中/极高；非法值不透传（core 侧还会再校验）。
const EFFORT_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh'];
const effortOf = b => (EFFORT_LEVELS.includes(b?.effort) ? b.effort : null);
// 队长机中转调用：校验授权后以队长自己的 slot 调 core
// chat.send 流式回 SSE（同 /api/chat 帧格式），密钥在 core
// 按队长 credentials 读取，全程不出队长机。
async function relayChatRoute(req, res, b, remoteIp) {
  const st = loadRelayState();
  if (!friendRateOk(remoteIp, 'relay-chat', 120))
    return json(res, 429, { ok: false, hint: '队长分配模型调用太频繁，稍后再试' }), true;
  const grant = st.grants.find(g => relayTokenOk(g, b.token));
  if (!grant)
    return json(res, 403, { ok: false, reason: 'relay_invalid',
      hint: '队长分配的模型授权无效或已被撤销：让队长重新分配，或在设置里配自己的模型' }), true;
  if (grant.status === 'revoked')
    return json(res, 403, { ok: false, reason: 'relay_revoked',
      hint: '队长已撤销分配给你的模型，这个模型已失效：让队长重新分配，或切回自己的模型' }), true;
  if (grant.status !== 'accepted')
    return json(res, 403, { ok: false, reason: 'relay_pending',
      hint: '队长分配的模型还没确认接受：先在顶部弹窗点接受再用' }), true;
  // 多模型授权校验：调用带 modelSlot 时必须在授权列表内
  // 且未被单模型撤销，伪造/未授权模型名直拒（密钥不出
  // 授权方机器，模型选择权也只在授权范围内）。旧调用不带
  // modelSlot 时用授权首模型（兼容旧队长机单模型）。
  const grantModels = sanitizeSuperModels(
    Array.isArray(grant.models) && grant.models.length
      ? grant.models
      : (grant.slot ? [grant.slot] : []));
  const wantSlot = superSlotOk(b.modelSlot || b.model || '');
  let useSlot = grant.slot;
  if (wantSlot) {
    const hitModel = grantModels.find(m => m.slot === wantSlot);
    if (!hitModel)
      return json(res, 403, { ok: false,
        reason: 'super_model_not_granted',
        hint: `模型「${wantSlot}」不在授权列表内，已拒绝：`
          + '重新申请授权该模型，或换已授权模型' }), true;
    if ((grant.revokedModels || []).includes(wantSlot))
      return json(res, 403, { ok: false, reason: 'relay_revoked',
        hint: `模型「${wantSlot}」的授权已被撤销，立即失效：`
          + '重新申请，或换其他已授权模型' }), true;
    useSlot = hitModel.slot;
  } else if (b.modelSlot || b.model) {
    return json(res, 403, { ok: false,
      reason: 'super_model_not_granted',
      hint: '模型标识不对，已拒绝：重新申请授权后再用' }), true;
  }
  // 并发上限按模型算：同一队友多模型并行各一路，不互相挤
  const inflightKey = `${grant.id}\0${useSlot}`;
  const running = relayInflight.get(inflightKey) || 0;
  if (running >= 2)
    return json(res, 429, { ok: false,
      hint: '这个模型同时跑的对话太多，等当前回复完再发' }), true;
  const messages = (Array.isArray(b.messages) ? b.messages : [])
    .filter(m => m && ['user', 'assistant'].includes(m.role)
      && (typeof m.content === 'string' || Array.isArray(m.content)))
    .slice(-40)
    .map(m => ({ role: m.role, content: typeof m.content === 'string'
      ? m.content.slice(0, 60000) : m.content }));
  if (!messages.length)
    return json(res, 400, { ok: false, hint: '对话内容为空' }), true;
  if (!coreBin())
    return json(res, 503, { ok: false, reason: 'core_outdated',
      hint: '队长机核心组件未就绪，分配模型暂时不可用：让队长更新忆链后再试' }), true;
  relayInflight.set(inflightKey, running + 1);
  const clientCtl = new AbortController();
  res.once('close', () => { if (!res.writableEnded) clientCtl.abort(); });
  let headersSent = false;
  let streamFailed = false;
  let usage = null;
  // 中转路缓存计量：工具环每轮 usage 分别累计（末帧覆盖
  // 会漏前面轮次的缓存命中）
  const relayCache = { prompt: 0, cached: 0, reported: 0 };
  let replyChars = 0;
  const ensureSse = () => {
    if (headersSent) return;
    headersSent = true;
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store', connection: 'keep-alive' });
  };
  const sse = obj => { ensureSse(); res.write('data: ' + JSON.stringify(obj) + '\n\n'); };
  try {
    const body = {
      slot: useSlot, messages,
      sessionId: `team-relay-${grant.id}`,
      useMemory: false,
      ...(effortOf(b) ? { effort: effortOf(b) } : {}),
      ...(Array.isArray(b.domains) && b.domains.length
        ? { domains: b.domains.slice(0, 2).map(x => String(x).slice(0, 40)) } : {}),
      ...(typeof b.role === 'string' && b.role
        ? { role: b.role.slice(0, 40) } : {}),
    };
    const r = await callCore({ body, op: 'chat.send', dbPath, credPath,
      dataDir, appRoot, workspace: workspaceRoot, codeVersion: VERSION,
      nodePath: process.execPath },
      600000, ev => {
        if (ev.event === 'delta' && (ev.content || ev.reasoningContent)) {
          replyChars += String(ev.content || '').length;
          sse({ choices: [{ delta: { content: ev.content || '',
            ...(ev.reasoningContent
              ? { reasoning_content: ev.reasoningContent } : {}) } }] });
        }
        if (ev.event === 'usage' && ev.usage) {
          usage = ev.usage;
          const cn = normalizeCacheUsage(ev.usage);
          if (cn.cacheReported) {
            relayCache.reported += 1;
            relayCache.prompt += cn.promptTokens || 0;
            relayCache.cached += cn.cachedTokens || 0;
          }
          sse({ choices: [], usage: ev.usage });
        }
        // 批次2：队友路工具/进度事件随中转帧透传给队长机，
        // 否则超级面板只看得到本机路、队友路读附件/跑命令全黑
        if (ev.event === 'progress' || ev.event === 'tool')
          sse({ memchain_event: ev });
      }, grant.id ? laneChannel(`relay${[...String(grant.id)]
        .reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7) % 4}`)
        : pickChatChannel(),
      { idleMs: 1800000, queueTimeoutMs: 120000, signal: clientCtl.signal });
    const out = r && r.body ? r.body : r;
    if (!r.ok || (out && out.ok === false)) {
      const hint = scrubVerbatimText(
        (out && out.hint) || r.hint || r.error || '队长分配模型调用失败');
      if (!headersSent)
        return json(res, r.httpStatus || r.status || 502,
          { ok: false, hint: `队长分配模型调用失败：${hint}` }), true;
      streamFailed = true;
      sse({ error: { message: `队长分配模型调用失败：${hint}` } });
    } else {
      // 用量记队长侧：上游 usage 真值优先，没有按字数估算标注
      const promptChars = messages.reduce((n, m) => n
        + (typeof m.content === 'string' ? m.content.length : 0), 0);
      const u = grant.usage || (grant.usage =
        { calls: 0, prompt: 0, reply: 0, total: 0, lastAt: 0 });
      u.calls += 1;
      u.prompt += usage?.prompt_tokens ?? Math.ceil(promptChars / 2);
      u.reply += usage?.completion_tokens ?? Math.ceil(replyChars / 2);
      u.total += usage?.total_tokens
        ?? (Math.ceil(promptChars / 2) + Math.ceil(replyChars / 2));
      u.cached = (u.cached || 0) + relayCache.cached;
      u.cachePrompt = (u.cachePrompt || 0) + relayCache.prompt;
      u.cacheReportedCalls = (u.cacheReportedCalls || 0)
        + relayCache.reported;
      u.cacheHitRate = u.cachePrompt > 0
        ? u.cached / u.cachePrompt : null;
      u.lastAt = Date.now();
      saveRelayState();
    }
  } catch (e) {
    if (!headersSent)
      return json(res, 502, { ok: false,
        hint: '队长机模型调用异常：' + scrubVerbatimText(e.message) }), true;
    streamFailed = true;
    sse({ error: { message: scrubVerbatimText(e.message) } });
  } finally {
    relayInflight.set(inflightKey,
      Math.max(0, (relayInflight.get(inflightKey) || 1) - 1));
  }
  ensureSse();
  if (!streamFailed) res.write('data: [DONE]\n\n');
  res.end();
  return true;
}
async function relayRoute(req, res, path, method, url) {
  const st = loadRelayState();
  const remoteIp = String(req.socket.remoteAddress || '')
    .replace(/^::ffff:/i, '');
  const local = isLoopbackRemote(req.socket.remoteAddress);
  if (method === 'GET' && path === '/api/team/model-relay-state' && local) {
    json(res, 200, { ok: true,
      grants: st.grants.map(relayPublicGrant),
      incoming: st.incoming.map(relayPublicIncoming),
      superRequests: st.superRequests.map(superPublicRequest),
      superOutgoing: st.superOutgoing.map(superPublicOutgoing) });
    return true;
  }
  if (method !== 'POST') return false;
  const RELAY_PATHS = [
    '/api/team/model-relay-offer', '/api/team/model-relay-accept',
    '/api/team/model-relay-decline', '/api/team/model-relay-revoke-notice',
    '/api/team/model-relay-chat',
    '/api/team/model-relay-grant-send', '/api/team/model-relay-grant-revoke',
    '/api/team/model-relay-offer-decide',
    '/api/team/super-agent-request', '/api/team/super-agent-grant',
    '/api/team/super-agent-decline', '/api/team/super-agent-request-send',
    '/api/team/super-agent-decide', '/api/team/super-agent-revoke',
    '/api/team/super-agent-revoke-notice',
    '/api/team/super-agent-room-apply',
    '/api/team/super-agent-request-failed',
  ];
  if (!RELAY_PATHS.includes(path)) return false;
  const b = await bodyJson(req, path === '/api/team/model-relay-chat'
    ? 3e7 : 65536);
  // ---- 局域网收件/中转 ----
  if (path === '/api/team/model-relay-offer') {
    if (!friendRateOk(remoteIp, 'relay-offer', 10))
      return json(res, 429, { ok: false, hint: '模型分配太频繁，稍后再试' }), true;
    const id = relayName(b.id, '');
    const token = String(b.token || '');
    const captainUrl = friendLanUrl(b.captainUrl);
    if (!id || token.length < 32 || !captainUrl || !relayName(b.model, ''))
      return json(res, 400, { ok: false, hint: '队长分配模型信息不对，已拒绝' }), true;
    // 同房新分配覆盖旧的待确认/已接受（队长更换模型）
    st.incoming = st.incoming.filter(g =>
      !(g.roomCode === relayName(b.roomCode, '') && g.status !== 'declined'));
    st.incoming.push({
      id, roomCode: relayName(b.roomCode, ''),
      captainName: relayName(b.captainName, '队长'),
      captainUrl, providerName: relayName(b.providerName, ''),
      model: relayName(b.model, ''), token,
      status: 'pending', at: Date.now(),
    });
    if (st.incoming.length > 20) st.incoming.splice(0, st.incoming.length - 20);
    saveRelayState();
    return json(res, 200, { ok: true }), true;
  }
  if (path === '/api/team/model-relay-accept'
      || path === '/api/team/model-relay-decline') {
    const grant = st.grants.find(g => g.id === b.id
      && relayTokenOk(g, b.token));
    if (!grant)
      return json(res, 403, { ok: false, hint: '模型分配授权对不上，已忽略' }), true;
    if (grant.status === 'revoked')
      return json(res, 403, { ok: false,
        hint: '这份模型分配已被队长撤销' }), true;
    grant.status = path.endsWith('accept') ? 'accepted' : 'declined';
    if (grant.status === 'accepted') grant.acceptedAt = Date.now();
    saveRelayState();
    return json(res, 200, { ok: true, status: grant.status }), true;
  }
  if (path === '/api/team/model-relay-revoke-notice') {
    const hit = st.incoming.find(g => g.id === b.id
      && relayHash(g.token) === String(b.tokenHash || ''));
    if (hit) {
      hit.status = 'revoked';
      saveRelayState();
    }
    return json(res, 200, { ok: true, known: !!hit }), true;
  }
  if (path === '/api/team/model-relay-chat') {
    trackResponseGeneration(res);
    return relayChatRoute(req, res, b, remoteIp);
  }
  // ---- 超级智能体局域网收件（直发加速路径；房间事件为
  // 主路径，见 super-agent-room-apply。地址可缺席）----
  if (path === '/api/team/super-agent-request') {
    if (!friendRateOk(remoteIp, 'super-request', 20))
      return json(res, 429, { ok: false, hint: '超级智能体申请太频繁，稍后再试' }), true;
    const id = relayName(b.id, '');
    if (!id)
      return json(res, 400, { ok: false, hint: '超级智能体申请信息不对，已拒绝' }), true;
    const req = applySuperRequest(st, {
      id, roomCode: relayName(b.roomCode, ''),
      captainName: relayName(b.captainName, '队长'),
      captainUrl: friendLanUrl(b.captainUrl) || '',
      requesterId: relayName(b.requesterId, ''),
      sessionId: relayName(b.sessionId, ''),
      sessionTitle: relayName(b.sessionTitle, '对话'),
      models: sanitizeRequestedSlots(b.models),
      publicKey: superPubKeyObj(b.publicKey)
        ? String(b.publicKey).trim() : '',
      status: 'pending', at: Date.now(), via: 'direct',
    });
    saveRelayState();
    return json(res, 200, { ok: true, status: req.status }), true;
  }
  if (path === '/api/team/super-agent-grant') {
    const id = relayName(b.id, '');
    const token = String(b.token || '');
    const out = st.superOutgoing.find(r => r.id === id);
    const models = sanitizeSuperModels(
      Array.isArray(b.models) && b.models.length ? b.models
        : (b.providerId && b.model
          ? [{ providerId: relayName(b.providerId, ''),
            providerName: relayName(b.providerName, ''),
            model: relayName(b.model, '') }]
          : (b.model ? [{ slot: superSlotOk(b.model)
            || `super / ${relayName(b.model, '')}`,
            providerName: relayName(b.providerName, ''),
            model: relayName(b.model, '') }] : [])));
    if (!id || token.length < 32 || !out || !models.length)
      return json(res, 400, { ok: false, hint: '超级智能体授权对不上，已拒绝' }), true;
    const created = applySuperGrant(st, out, { token,
      memberUrl: friendLanUrl(b.memberUrl) || '', models });
    if (!created.length)
      return json(res, 400, { ok: false,
        hint: '授权模型不在申请清单内，已拒绝' }), true;
    saveRelayState();
    return json(res, 200, { ok: true,
      models: created.map(g => g.slot) }), true;
  }
  if (path === '/api/team/super-agent-decline') {
    const out = st.superOutgoing.find(r => r.id === relayName(b.id, ''));
    if (out && out.status === 'pending') {
      out.status = 'declined'; saveRelayState();
    }
    return json(res, 200, { ok: true, known: !!out,
      hint: '对方已拒绝，可再申请' }), true;
  }
  if (path === '/api/team/super-agent-revoke-notice') {
    // 对方撤销通知：必须对上授权令牌哈希才生效，局域网
    // 陌生人凭 id 猜测撤不掉别人的超级智能体。支持单模型
    // （modelSlot）与整队友撤销，立即失效。
    const id = relayName(b.id, '');
    const hash = String(b.tokenHash || '');
    const grant = st.grants.find(g => g.id === id && g.kind === 'super'
      && g.tokenHash === hash);
    const inc = st.incoming.find(g => g.kind === 'super'
      && (g.requestId || g.id) === id && relayHash(g.token) === hash);
    if (!grant && !inc)
      return json(res, 403, { ok: false, hint: '超级智能体撤销通知对不上，已忽略' }), true;
    applySuperRevoke(st, { requestId: id,
      modelSlot: b.modelSlot || '', fromId: null });
    saveRelayState();
    return json(res, 200, { ok: true }), true;
  }
  // ---- 本机操作 ----
  if (!local)
    return json(res, 403, { ok: false, hint: '模型分配操作只能在本机进行' }), true;
  if (path === '/api/team/model-relay-grant-send') {
    const toUrl = friendLanUrl(b.toUrl);
    const captainUrl = friendLanUrl(b.captainUrl);
    const providerId = relayName(b.providerId, '');
    const model = relayName(b.model, '');
    if (!toUrl)
      return json(res, 400, { ok: false,
        hint: '没认准这位队友的局域网地址：确认他打开忆链、连同一 WiFi，从附近列表刷新后再分配' }), true;
    if (!captainUrl)
      return json(res, 400, { ok: false,
        hint: '没拿到队长机局域网地址：确认本机连了 WiFi 后重试' }), true;
    if (!providerId || !model || !relayName(b.memberId, ''))
      return json(res, 400, { ok: false, hint: '先选一个你已配置的模型再分配' }), true;
    // 同房同队员旧授权先撤销（更换模型），旧令牌立即失效
    for (const g of st.grants) {
      if (g.roomCode === relayName(b.roomCode, '')
          && g.memberId === relayName(b.memberId, '')
          && g.status !== 'revoked' && g.status !== 'declined') {
        g.status = 'revoked';
      }
    }
    const token = randomBytes(24).toString('hex');
    const grant = {
      id: `relay-${Date.now().toString(36)}${randomBytes(4).toString('hex')}`,
      roomCode: relayName(b.roomCode, ''),
      memberId: relayName(b.memberId, ''),
      memberName: relayName(b.memberName, '队友'),
      providerId, providerName: relayName(b.providerName, providerId),
      model, slot: `${providerId} / ${model}`,
      tokenHash: relayHash(token), toUrl,
      status: 'pending',
      usage: { calls: 0, prompt: 0, reply: 0, total: 0, lastAt: 0 },
      createdAt: Date.now(), acceptedAt: 0,
    };
    st.grants.push(grant);
    if (st.grants.length > 50) st.grants.splice(0, st.grants.length - 50);
    saveRelayState();
    try {
      await relayDeliver(toUrl, '/api/team/model-relay-offer', {
        id: grant.id, roomCode: grant.roomCode,
        captainName: relayName(b.captainName, '队长'),
        captainUrl, providerName: grant.providerName,
        model: grant.model, token,
      });
    } catch (e) {
      grant.status = 'revoked';
      saveRelayState();
      throw e;
    }
    return json(res, 200, { ok: true, grant: relayPublicGrant(grant) }), true;
  }
  if (path === '/api/team/model-relay-grant-revoke') {
    const grant = st.grants.find(g => g.id === b.id);
    if (!grant)
      return json(res, 404, { ok: false, hint: '这份模型分配已不存在，刷新再看' }), true;
    // 先本地撤销立即失效，再尽力通知队友（通知不到中转
    // 也已直拒，队友下次调用会明示失效）
    grant.status = 'revoked';
    saveRelayState();
    let warn = '';
    if (grant.toUrl) {
      try {
        await relayDeliver(grant.toUrl,
          '/api/team/model-relay-revoke-notice',
          { id: grant.id, tokenHash: grant.tokenHash }, 4000);
      } catch { warn = '已撤销并立即失效；没通知到对方，他下次用时会明示失效'; }
    }
    return json(res, 200, { ok: true, grant: relayPublicGrant(grant),
      ...(warn ? { warn } : {}) }), true;
  }
  if (path === '/api/team/model-relay-offer-decide') {
    const hit = st.incoming.find(g => g.id === b.id);
    if (!hit)
      return json(res, 404, { ok: false,
        hint: '这份模型分配已处理或已过期，刷新团队页再看' }), true;
    if (hit.status === 'revoked')
      return json(res, 403, { ok: false,
        hint: '队长已撤销这份模型分配，已失效' }), true;
    if (b.accept) {
      // 先通知队长机确认，队长离线明示不假装已接受
      await relayDeliver(hit.captainUrl, '/api/team/model-relay-accept',
        { id: hit.id, token: hit.token });
      hit.status = 'accepted';
    } else {
      hit.status = 'declined';
      try {
        await relayDeliver(hit.captainUrl, '/api/team/model-relay-decline',
          { id: hit.id, token: hit.token }, 4000);
      } catch { /* 已本地拒绝，队长侧待确认自然过期 */ }
    }
    saveRelayState();
    return json(res, 200, { ok: true, status: hit.status,
      incoming: relayPublicIncoming(hit) }), true;
  }
  // ---- 超级智能体本机操作（进房申请全部模型）----
  if (path === '/api/team/super-agent-request-send') {
    // 地址可缺席：房间事件是主路径，直发只是加速。只要
    // 对方在房间名单里就能申请，不用 IP 添加/先加好友。
    const memberId = relayName(b.memberId, '');
    if (!memberId)
      return json(res, 400, { ok: false,
        hint: '先选一位房间里的队友再申请' }), true;
    const toUrl = friendLanUrl(b.toUrl) || '';
    const captainUrl = friendLanUrl(b.captainUrl) || '';
    const id = `super-${Date.now().toString(36)}${randomBytes(4).toString('hex')}`;
    const keys = superKeyPair();
    const out = {
      id, roomCode: relayName(b.roomCode, ''),
      memberId, memberName: relayName(b.memberName, '队员'),
      requesterId: relayName(b.requesterId, ''),
      sessionId: relayName(b.sessionId, ''),
      sessionTitle: relayName(b.sessionTitle, '对话'),
      models: sanitizeRequestedSlots(b.models),
      grantedModels: [], publicKey: keys.publicKey,
      privateKeyJwk: keys.privateKeyJwk,
      status: 'pending', model: '', at: Date.now(),
      via: toUrl ? 'room+direct' : 'room',
    };
    st.superOutgoing.push(out);
    if (st.superOutgoing.length > 30) st.superOutgoing.splice(0, st.superOutgoing.length - 30);
    saveRelayState();
    // 房间事件载荷：前端经 teamPush/teamPushRemote 发出，
    // 对方前端收到生成本地申请弹窗。公钥在事件里，令牌
    // 回执密封后只有本机私钥能解。
    const roomPayload = {
      requestId: id, toMemberId: memberId,
      requesterName: relayName(b.captainName, '队长'),
      captainUrl, sessionId: out.sessionId,
      sessionTitle: out.sessionTitle, models: out.models,
      publicKey: keys.publicKey,
      expiresAt: Date.now() + 72 * 3600 * 1000,
    };
    let directDelivered = false; let warn = '';
    if (toUrl) {
      try {
        await relayDeliver(toUrl, '/api/team/super-agent-request', {
          id, roomCode: out.roomCode,
          captainName: roomPayload.requesterName, captainUrl,
          requesterId: out.requesterId, sessionId: out.sessionId,
          sessionTitle: out.sessionTitle, models: out.models,
          publicKey: keys.publicKey,
        }, 4000);
        directDelivered = true;
      } catch {
        warn = '直发没送到，改走房间事件申请（对方在房里就能收到）';
      }
    }
    return json(res, 200, { ok: true,
      request: superPublicOutgoing(out), roomPayload,
      directDelivered, ...(warn ? { warn } : {}) }), true;
  }
  if (path === '/api/team/super-agent-request-failed') {
    // 房间事件与直发都没送到：前端回报，申请置失败可重试
    const out = st.superOutgoing.find(r => r.id === relayName(b.id, ''));
    if (out && out.status === 'pending') {
      out.status = 'failed'; saveRelayState();
    }
    return json(res, 200, { ok: true, known: !!out }), true;
  }
  if (path === '/api/team/super-agent-room-apply') {
    // 房间事件落账：前端把 pull 到的 super-* 事件转发本机
    // sidecar。只认发给我的、发送者对得上对方的事件；
    // 发送者身份由队长机 core 按成员令牌鉴权（事件 memberId
    // 不是 payload 自报），冒名申请/回执/撤销在此再验一遍。
    const myId = relayName(b.myId, '');
    const ev = b.event && typeof b.event === 'object' ? b.event : {};
    const fromId = relayName(ev.memberId, '');
    const p = ev.payload && typeof ev.payload === 'object'
      ? ev.payload : {};
    const toId = relayName(p.toMemberId, '');
    if (!myId || !fromId || fromId === myId || toId !== myId)
      return json(res, 200, { ok: true, known: false,
        applied: false }), true;
    const roomCode = relayName(b.roomCode, '');
    if (ev.type === 'super-request') {
      const id = relayName(p.requestId, '');
      const expiresAt = Number(p.expiresAt) || 0;
      if (!id || (expiresAt && expiresAt < Date.now()))
        return json(res, 200, { ok: true, known: false,
          applied: false, hint: '申请已过期，可让对方再申请' }), true;
      const req = applySuperRequest(st, {
        id, roomCode,
        captainName: relayName(p.requesterName, '队长'),
        captainUrl: friendLanUrl(p.captainUrl) || '',
        requesterId: fromId,
        sessionId: relayName(p.sessionId, ''),
        sessionTitle: relayName(p.sessionTitle, '对话'),
        models: sanitizeRequestedSlots(p.models),
        publicKey: superPubKeyObj(p.publicKey)
          ? String(p.publicKey).trim() : '',
        status: 'pending', at: Date.now(), via: 'room',
      });
      saveRelayState();
      return json(res, 200, { ok: true, known: true,
        applied: req.status === 'pending',
        status: req.status }), true;
    }
    if (ev.type === 'super-response') {
      const id = relayName(p.requestId, '');
      const out = st.superOutgoing.find(r => r.id === id);
      if (!out || out.memberId !== fromId)
        return json(res, 200, { ok: true, known: false,
          applied: false }), true;
      if (!p.accept) {
        if (out.status === 'pending') out.status = 'declined';
        saveRelayState();
        return json(res, 200, { ok: true, known: true,
          applied: true, status: out.status,
          hint: '对方已拒绝，可再申请' }), true;
      }
      const opened = superUnseal(out.privateKeyJwk, id, p.sealed);
      if (!opened)
        return json(res, 200, { ok: true, known: true,
          applied: false,
          hint: '授权回执解不开（可能不是发给你的），已忽略' }), true;
      const created = applySuperGrant(st, out, {
        token: String(opened.token || ''),
        memberUrl: friendLanUrl(opened.memberUrl)
          || friendLanUrl(p.memberUrl)
          || friendLanUrl(b.memberUrlHint) || '',
        models: opened.models,
      });
      saveRelayState();
      return json(res, 200, { ok: true, known: true,
        applied: created.length > 0, status: out.status,
        models: created.map(g => g.slot) }), true;
    }
    if (ev.type === 'super-revoke') {
      const id = relayName(p.requestId, '');
      const known = applySuperRevoke(st, { requestId: id,
        modelSlot: p.modelSlot || '', fromId });
      saveRelayState();
      return json(res, 200, { ok: true, known,
        applied: known }), true;
    }
    return json(res, 200, { ok: true, known: false,
      applied: false }), true;
  }
  if (path === '/api/team/super-agent-decide') {
    const hit = st.superRequests.find(r => r.id === b.id);
    if (!hit)
      return json(res, 404, { ok: false, hint: '这份超级智能体申请已处理或已过期' }), true;
    const roomBase = { requestId: hit.id,
      toMemberId: hit.requesterId || '' };
    if (!b.accept) {
      hit.status = 'declined'; saveRelayState();
      let directDelivered = false;
      if (hit.captainUrl) {
        try {
          await relayDeliver(hit.captainUrl,
            '/api/team/super-agent-decline', { id: hit.id }, 4000);
          directDelivered = true;
        } catch { /* 房间事件回执兜底 */ }
      }
      return json(res, 200, { ok: true, status: 'declined',
        directDelivered,
        roomPayload: { ...roomBase, accept: false },
        hint: '已拒绝，对方可再申请' }), true;
    }
    // 同意授权全部所选模型：前端传本机模型清单（已与申请
    // 清单取交集），sidecar 再按申请清单白名单过滤，清单
    // 外模型不授权。旧单模型字段兼容。
    let models = sanitizeSuperModels(
      Array.isArray(b.models) && b.models.length ? b.models
        : (b.providerId && b.model
          ? [{ providerId: relayName(b.providerId, ''),
            providerName: relayName(b.providerName, ''),
            model: relayName(b.model, '') }] : []));
    if (Array.isArray(hit.models) && hit.models.length)
      models = models.filter(m => hit.models.includes(m.slot));
    if (!models.length)
      return json(res, 400, { ok: false,
        hint: '申请的模型你本机没有（或还没配置自己的模型）：'
          + '到设置 → 模型添加后再同意，密钥只留在你电脑' }), true;
    const memberUrl = friendLanUrl(b.memberUrl) || '';
    const token = randomBytes(24).toString('hex');
    const grant = {
      id: hit.id, roomCode: hit.roomCode,
      memberId: hit.requesterId || 'captain',
      requesterId: hit.requesterId || '',
      memberName: hit.captainName,
      providerId: models[0].providerId,
      providerName: models[0].providerName, model: models[0].model,
      slot: models[0].slot, models, revokedModels: [],
      tokenHash: relayHash(token), toUrl: hit.captainUrl || '',
      status: 'accepted', kind: 'super',
      sessionId: hit.sessionId, sessionTitle: hit.sessionTitle,
      usage: { calls: 0, prompt: 0, reply: 0, total: 0, lastAt: 0 },
      createdAt: Date.now(), acceptedAt: Date.now(),
    };
    st.grants = st.grants.filter(g => g.id !== hit.id);
    st.grants.push(grant);
    hit.status = 'accepted'; saveRelayState();
    // 令牌密封进房间回执（只有申请者私钥能解）；直发加速
    // 失败不回滚授权，房间路径独立可用
    const sealed = hit.publicKey
      ? superSeal(hit.publicKey, hit.id,
        { token, memberUrl, models }) : null;
    let directDelivered = false; let warn = '';
    if (hit.captainUrl) {
      try {
        await relayDeliver(hit.captainUrl,
          '/api/team/super-agent-grant', {
            id: hit.id, token, memberUrl, models,
            providerName: grant.providerName, model: grant.model,
          }, 4000);
        directDelivered = true;
      } catch {
        warn = '直发授权没送到，改走房间事件回执';
      }
    }
    if (!memberUrl)
      warn = (warn ? `${warn}；` : '')
        + '没拿到本机局域网地址：对方调用时可能连不上，'
        + '确认连了 WiFi 后让对方重新申请';
    return json(res, 200, { ok: true, status: 'accepted',
      model: grant.model, models: models.map(m => m.slot),
      directDelivered,
      roomPayload: { ...roomBase, accept: true, sealed,
        memberUrl },
      ...(warn ? { warn } : {}) }), true;
  }
  if (path === '/api/team/super-agent-revoke') {
    // 撤销单模型（id=incoming 或带 modelSlot）或整队友
    // （id=requestId 且 scope=all / 无 modelSlot）。本机先
    // 撤销立即失效，再房间事件+直发双路通知对方。
    const id = relayName(b.id, '');
    const incById = st.incoming.find(g => g.id === id
      && g.kind === 'super');
    const requestId = incById
      ? (incById.requestId || incById.id) : id;
    const grant = st.grants.find(g => g.id === requestId
      && g.kind === 'super');
    const out = st.superOutgoing.find(r => r.id === requestId);
    const req = st.superRequests.find(r => r.id === requestId);
    const incs = st.incoming.filter(g => g.kind === 'super'
      && (g.requestId || g.id) === requestId);
    if (!grant && !out && !req && !incs.length)
      return json(res, 404, { ok: false, hint: '这份超级智能体授权已不存在' }), true;
    const modelSlot = b.scope === 'all' ? ''
      : (superSlotOk(b.modelSlot) || incById?.slot || '');
    const peerId = grant
      ? (grant.requesterId || grant.memberId)
      : (out?.memberId || incs[0]?.memberId || '');
    const peerUrl = incs[0]?.captainUrl || grant?.toUrl || '';
    const tokenHash = incs[0] ? relayHash(incs[0].token)
      : grant ? grant.tokenHash : '';
    applySuperRevoke(st, { requestId, modelSlot, fromId: null });
    if (req && !grant && req.status === 'pending')
      req.status = 'declined';
    saveRelayState();
    let directDelivered = false;
    if (peerUrl && tokenHash) {
      try {
        await relayDeliver(peerUrl,
          '/api/team/super-agent-revoke-notice',
          { id: requestId, tokenHash, modelSlot }, 4000);
        directDelivered = true;
      } catch { /* 房间事件通知兜底 */ }
    }
    return json(res, 200, { ok: true,
      hint: modelSlot
        ? `已撤销模型「${modelSlot}」，立即失效`
        : '已撤销全部模型授权，立即失效',
      directDelivered,
      roomPayload: { requestId, toMemberId: peerId,
        modelSlot, scope: modelSlot ? 'model' : 'all' } }), true;
  }
  return false;
}
// 队友侧 /api/chat 中转转发：slot「team-relay / 模型名」走
// 队长机中转，SSE 原样透传；无已接受授权/队长离线明示。
async function relayMemberChat(req, res, b) {
  const st = loadRelayState();
  const superId = typeof b.slot === 'string' && b.slot.startsWith('team-super / ')
    ? b.slot.slice('team-super / '.length).trim() : '';
  const hit = superId
    ? st.incoming.find(g => g.id === superId && g.status === 'accepted')
    : st.incoming.find(g => g.status === 'accepted' && g.kind !== 'super');
  if (!hit)
    return json(res, 403, { ok: false, reason: 'relay_revoked',
      hint: '这个队员智能体授权已失效或还没同意：重新右击对话组成超级智能体申请，或切回自己的模型' });
  const clientCtl = new AbortController();
  res.once('close', () => { if (!res.writableEnded) clientCtl.abort(); });
  let upstream;
  try {
    upstream = await fetch(`${hit.captainUrl}/api/team/model-relay-chat`, {
      signal: clientCtl.signal, // 0.6.4 长推理无硬停：只认用户停止断开
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-memchain-client': '1' },
      body: JSON.stringify({
        token: hit.token, messages: b.messages,
        // 多模型授权：带模型标识，队友机按授权列表校验
        ...(hit.slot ? { modelSlot: hit.slot } : {}),
        ...(effortOf(b) ? { effort: effortOf(b) } : {}),
        ...(b.domains ? { domains: b.domains } : {}),
        ...(b.role ? { role: b.role } : {}),
      }),
    });
  } catch {
    return json(res, 502, { ok: false, reason: 'relay_captain_offline',
      hint: '对方离线或不在同一 WiFi，这个智能体暂时不可用：等对方打开忆链，或切回自己的模型' });
  }
  const ctype = upstream.headers.get('content-type') || '';
  if (!upstream.ok || ctype.includes('application/json')) {
    let body = {};
    try { body = await upstream.json(); } catch { body = {}; }
    if (body.reason === 'relay_revoked' || body.reason === 'relay_invalid'
      || body.reason === 'super_model_not_granted') {
      hit.status = 'revoked';
      if (hit.kind === 'super')
        syncSuperOutgoing(st, hit.requestId || hit.id);
      saveRelayState();
    }
    return json(res, upstream.status || 502, { ok: false,
      reason: body.reason || 'relay_failed',
      hint: body.hint || `队长分配模型调用失败（HTTP ${upstream.status}）` });
  }
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store', connection: 'keep-alive' });
  try {
    for await (const chunk of upstream.body) res.write(chunk);
  } catch { /* 队长机中途断开，前端以断流明示 */ }
  return res.end();
}

// 超级智能体多路真并行：slots 含 team-super 时 sidecar 编排——
// 自己模型走本机 core（每路独立 core 通道，不再挤 'model'
// 单通道串行排队）、队员智能体经队员机中转流式逐块到达
// （不再 r.text() 整段缓冲），全部同一时刻发出。黑板
// fact-intent：首轮各路并行探索并逐行追加 FACT/INTENT，
// GOAL 命中立即早停其余路（AbortController 真断流）；
// 首轮后未认领 intent 由各路 claim 认领跟进（防双认领+
// 心跳续租+超时释放），新 fact 下一轮可见。聚合速率表：
// 每路累计 token（usage 真值优先、无则字符估算标注）以
// lane-rate 事件实时推送。
// 动态 core 通道：每路一个独立 core 进程通道，路与路之间
// 不排队；同路后续调用（汇总/跟进）复用同通道保序。
function laneChannel(name) {
  if (!channels[name])
    channels[name] = { proc: null, buf: '', waiters: [], chain: Promise.resolve() };
  return name;
}
// 每路标签：队友路用授权真值「队友名 · 模型名」，本机路
// 用 slot「本机 · provider / model」；进度/步骤/汇总全程
// 同一标签，不再只报「路N」认不出是谁在跑。
function superLaneLabel(slot) {
  if (slot.startsWith('team-super / ')) {
    const hit = loadRelayState().incoming.find(
      g => g.id === slot.slice(13).trim() && g.kind === 'super'
        && g.status === 'accepted');
    if (!hit) return '队员智能体 · 授权已失效';
    const who = hit.memberName || hit.captainName || '队员';
    return hit.model ? `${who} · ${hit.model}` : who;
  }
  return `本机 · ${slot}`;
}
async function superSlotCall(slot, prompt, b, signal, onDelta, laneIdx = 0, onToolEvent = null) {
  const emitDelta = onDelta || (() => {});
  if (slot.startsWith('team-super / ')) {
    const st = loadRelayState();
    const hit = st.incoming.find(g => g.id === slot.slice(13).trim()
      && g.status === 'accepted');
    if (!hit) throw new Error('队员智能体授权已失效');
    if (hit.sessionId && b.sessionId && hit.sessionId !== b.sessionId)
      throw new Error('这个队员智能体只作用于申请的那个对话');
    const r = await fetch(`${hit.captainUrl}/api/team/model-relay-chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-memchain-client': '1' },
      body: JSON.stringify({ token: hit.token,
        ...(hit.slot ? { modelSlot: hit.slot } : {}),
        messages: [{ role: 'user', content: prompt }],
        ...(effortOf(b) ? { effort: effortOf(b) } : {}) }),
      // 0.6.4 长推理无硬停：队员路只认早停/用户停止信号，
      // 不再 180s 硬超时掐慢路
      signal,
    });
    if (!r.ok) {
      // 队员机 JSON 错误带 hint 人话，不吞成状态码
      let hint = '';
      try { hint = JSON.parse(await r.text()).hint || ''; }
      catch { /* 非 JSON 错误体 */ }
      throw new Error(hint
        ? `队员智能体调用失败：${scrubVerbatimText(hint)}`
        : `队员智能体调用失败 HTTP ${r.status}`);
    }
    if (!r.body) throw new Error(`队员智能体调用失败 HTTP ${r.status}`);
    // 流式逐块解析：各路输出交错到达、面板同时增长
    const reader = r.body.getReader();
    const dec = new TextDecoder();
    let buf = ''; let out = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line.startsWith('data:')) continue;
        const d = line.slice(5).trim();
        if (!d || d === '[DONE]') continue;
        try {
          const j = JSON.parse(d);
          // 队友机中转帧里的工具/进度事件同样透传，不只收正文
          if (j.memchain_event) onToolEvent?.(j.memchain_event);
          const delta = j.choices?.[0]?.delta?.content || '';
          if (delta) { out += delta; emitDelta(delta, null); }
          // 队友路推理流只计量进速率，不进正文/黑板
          const reasoning = j.choices?.[0]?.delta?.reasoning_content || '';
          if (reasoning && !delta) emitDelta(reasoning, null, true);
          if (j.usage) emitDelta('', j.usage);
          if (j.error?.message) throw new Error(scrubVerbatimText(j.error.message));
        } catch (e) {
          if (e instanceof SyntaxError) continue; // 跳过坏帧
          throw e;
        }
      }
    }
    if (!out.trim()) throw new Error('队员智能体没有返回内容');
    return out;
  }
  let out = '';
  const r = await callCore({ body: { slot, messages: [{ role: 'user', content: prompt }],
      sessionId: `super-multi-${Date.now().toString(36)}-${laneIdx}`, useMemory: false,
      ...(effortOf(b) ? { effort: effortOf(b) } : {}),
      // 修复C：知识摘要已一次性注入任务（全路同等），本机路
      // 不再每路每轮带 domains 重复注入全文；摘要没注入成
      // （检索失败）才回落旧口径并已明示事件
      ...(Array.isArray(b.domains) && !b.kbSummaryInjected ? { domains: b.domains } : {}) },
    op: 'chat.send', dbPath, credPath, dataDir, appRoot,
    workspace: workspaceRoot, codeVersion: VERSION,
    nodePath: process.execPath }, 600000,
    ev => {
      if (ev.event === 'delta' && ev.content) {
        out += ev.content; emitDelta(ev.content, null);
      }
      // 推理流只计量不进正文/黑板；工具/进度事件透传给
      // 调用方标路名上屏（此前超级各路工具进度全被丢弃，
      // 面板只剩心跳，读附件/解压/跑命令都看不见）
      if (ev.event === 'delta' && ev.reasoningContent && !ev.content)
        emitDelta(ev.reasoningContent, null, true);
      if (ev.event === 'tool' || ev.event === 'progress')
        onToolEvent?.(ev);
      if (ev.event === 'usage' && ev.usage) emitDelta('', ev.usage);
    },
    // 超级每路独立 core 通道真并行；汇总路无专属道，
    // 走 chat 池挑最闲通道，不排队等某一路的通道
    laneIdx == null ? pickChatChannel() : laneChannel(`super${laneIdx}`),
    { idleMs: 1800000, queueTimeoutMs: 120000, signal });
  const body = r && r.body ? r.body : r;
  if (!r.ok || (body && body.ok === false))
    throw new Error((body && body.hint) || r.hint || '本机模型调用失败');
  return out;
}
// Cairn 协议/方法论/三路提示词在 super-board.mjs（与 Rust 同口径）
// 降级提议待决登记：弹窗四选项用户点才执行；无 UI/超时
// 默认继续原流程（不自动降级/停下）。decide 接口本机专用
// （LAN 门禁已拦非本机 /api/*，见 [lan] 段）。
const pendingDowngrade = new Map();
async function superMultiCompute(b, onEvent = () => {}, signal) {
  const allSlots = (Array.isArray(b.slots) ? b.slots : [])
    .map(x => String(x || '').trim()).filter(Boolean).slice(0, 12);
  let task = String(b.task || '').slice(0, 60000);
  if (!allSlots.length || !task) throw new Error('超级智能体还没选模型或任务为空');
  // 难度路由（第5轮）：并发只在能提高时开。简单题单路
  // bootstrap 直解、命中不开多路，未命中升级三路；中等
  // 三路；难题全路。forceLanes 显式全开才不路由。
  const difficulty = classifyDifficulty(task,
    Array.isArray(b.attachments) ? b.attachments : []);
  const lanePlan = planLanes(allSlots.length, difficulty,
    { force: b.forceLanes === true });
  let slots = allSlots.slice(0, lanePlan.lanes);
  const baseLabels = allSlots.map(superLaneLabel);
  const labels = [...baseLabels];
  // 模型替补：chains[i]=第 i 路替补 slot 顺序（主选即
  // allSlots[i]，与难度路由/escalate 扩路同索引不串位），
  // failover={states:[每路状态],health:{slot:健康账}} 前端
  // 持久化回传。队友路无本地替补配置时链长 1，掉线明示
  // 失败不假装；路数不设三槽上限（allSlots 上限 12 不变）。
  const foChains = allSlots.map((slot, i) => [slot,
    ...(Array.isArray(b.chains?.[i]) ? b.chains[i] : [])
      .map(x => String(x || '').trim())
      .filter(x => x && x !== slot && !x.startsWith('team-super / '))]);
  const foHealth = (b.failover?.health && typeof b.failover.health === 'object'
    && !Array.isArray(b.failover.health)) ? b.failover.health : {};
  const foStates = foChains.map((chain, i) =>
    sanitizeLaneState(b.failover?.states?.[i], chain));
  const foActual = allSlots.map((slot, i) => foStates[i].active || slot);
  const foLabel = i => i >= allSlots.length ? `${baseLabels[0]}·周期纠偏`
    : foActual[i] === allSlots[i] ? baseLabels[i]
    : `${superLaneLabel(foActual[i])}（替补中${isDegraded(allSlots[i], foActual[i]) ? '·降级' : ''}）`;
  const laneTracker = makeLaneTracker({
    barrenRounds: Math.max(1, Math.trunc(Number(b.laneBarrenRounds)) || 2),
    barrenTimeoutMs: Math.max(0, Math.trunc(Number(b.laneBarrenTimeoutMs)) || 240000),
  });
  const abortedSpent = [];
  // 降级多信号账：每轮结束记带证据事实数，尾部连续无增长
  // 轮数=零突破轮数；窗口内有新事实绝不提议
  const factRounds = [];
  let pivotRounds = 0; // 零突破换思路扩路轮数（上限2）
  let conclusionGate = null;
  const noteFactRound = () => factRounds.push(
    board.snapshot().facts.filter(f => f.id > 0 && f.evidence && !f.refuted).length);
  // 事实即时上板：新 fact 一产出就推 board-fact 事件（与
  // 控制台实时同源）并唤醒空闲路立即领新意图不空转
  let boardWaiters = [];
  const wakeBoard = () => { const w = boardWaiters; boardWaiters = [];
    w.forEach(r => r()); };
  const waitBoard = ms => new Promise(r => {
    const t = setTimeout(r, ms); boardWaiters.push(() => { clearTimeout(t); r(); });
  });
  let verifierRan = false, verifierRefuted = 0;
  // 修复C 知识库去重增量：只检索一次 top3 摘要注入任务头，
  // 本机路与队友路（提示词同带任务）同等可见；后续轮次只带
  // 黑板增量事实。旧口径本机路每路每轮注入 3600 字全文、
  // 队友路零注入，各路上下文不对等且重复烧 token。
  if (Array.isArray(b.domains) && b.domains.length) {
    try {
      // 门控检索（权重审计 P0）：绝对门槛+断崖+MMR，弱相关
      // 0 条不注入全路，裁决计数上屏可对账
      // 查询头尾各半（旧口径只截前 2000 字，题面尾部约束/
      // 验收格式永远进不了检索）
      const kbQuery = task.length <= 2000 ? task
        : `${task.slice(0, 1200)}\n${task.slice(-800)}`;
      const kr = await coreData('knowledge.search',
        { domains: b.domains.slice(0, 8), q: kbQuery,
          limit: 3, gated: true },
        { channel: 'read', timeout: 5000 });
      const hits = kr?.body?.hits || [];
      const gateOut = (kr?.body?.gateDecisions || [])
        .filter(d => !d.kept).length;
      // P0 记账：按实际送达条数报（预算省略不宣称已注入）
      const summaryRep = knowledgeSummaryBlockReport(hits, 1200);
      const summary = summaryRep.text;
      if (summary) {
        const arb = arbitrateInjection([
          { name: '知识库摘要', priority: INJECTION_PRIORITY.knowledge, text: summary },
        ], 1200);
        task = `${arb.blocks[0].text}\n\n${task}`;
        b = { ...b, kbSummaryInjected: true };
        onEvent({ event: 'progress', kind: 'knowledge-inject',
          kernelName: KERNEL_NAME, coreVersion: kernelVersionOf(),
          deliveredTitles: summaryRep.deliveredTitles,
          omittedTitles: summaryRep.omittedTitles,
          packTrust: kr?.body?.packTrust || null,
          text: `知识库门控通过 ${hits.length} 条、实际送达 ${summaryRep.deliveredTitles.length} 条（拦截弱相关/近重复 ${gateOut} 条${summaryRep.omittedTitles.length ? `，预算省略 ${summaryRep.omittedTitles.length} 条` : ''}）摘要已一次性注入全路（含队友路同等摘要，${arb.totalChars} 字），后续轮次只带增量事实不重复注入` });
      } else {
        onEvent({ event: 'progress', kind: 'knowledge-inject',
          kernelName: KERNEL_NAME, coreVersion: kernelVersionOf(),
          text: `知识库门控 0 条通过（拦截弱相关/近重复 ${gateOut} 条），本轮不注入知识摘要，不拿噪声污染各路` });
      }
    } catch {
      onEvent({ event: 'progress', kind: 'knowledge-inject',
          kernelName: KERNEL_NAME, coreVersion: kernelVersionOf(),
        text: '知识库摘要检索失败：本机路回落逐路注入，队友路本轮无知识注入（已明示，不假装同等）' });
    }
  }
  onEvent({ event: 'progress', kind: 'efficiency-route',
    text: `效率路由：${lanePlan.reason}（预计收益：${difficulty.expectedGain}）` });
  // 黑板变化即推结构化 board 事件（复用 /api/multi SSE 的
  // memchain_event 通道，kind=board 不进 trace）；前端转临时
  // 节点实时进右栏/Alt 全屏，不再等整轮结束拼 steps 才可见。
  // fact/intent 增长同时唤醒空闲路立即领新意图。
  let lastBoardSignal = 1;
  // 片段检查点（0.7.21 组队路）：续聊句+sessionId 才恢复
  // 最新片段（新题不污染，freshStart 明示全新）；每段黑板
  // 实质变化同步落盘，停止/取消/崩溃后从最新片段续
  const segSession = b.sessionId ? String(b.sessionId) : '';
  const segPrev = segSession && b.freshStart !== true
    ? loadResumeCheckpoint(segSession) : null;
  const segRestore = segPrev && isContinuationTask(task) ? segPrev : null;
  let segState = segRestore;
  let segSig = '';
  let segBudget = segRestore?.budgetUsed || 0;
  const persistSegment = (snap, reason = 'segment', force = false, summary = '') => {
    if (!segSession) return null;
    const cp = buildSegmentCheckpoint(snap, segState, reason,
      segBudget, summary);
    const sig = segmentSignature(cp);
    if (!force && sig === segSig) return null;
    segSig = sig;
    const saved = saveResumeCheckpoint(segSession, cp);
    if (saved) segState = cp;
    onEvent({ event: 'progress', kind: 'resume-checkpoint',
      phase: '续聊快照', kernelName: KERNEL_NAME,
      kernelVersion: kernelVersionOf(),
      coreVersion: lastHealthBody?.coreVersion || null,
      segmentSeq: cp.segmentSeq, continuationToken: cp.continuationToken,
      text: `片段检查点#${cp.segmentSeq}已${saved ? '落盘' : '落盘失败'}：goal=${cp.goal}；唯一下一步=${cp.nextAction}；已证 ${cp.provenFacts.length} 死路 ${cp.deadRoutes.length} 活意图 ${cp.liveIntents.length}；停止/取消/崩溃后从本片段恢复，禁整轮重开` });
    return cp;
  };
  // board 全量快照帧同时喂前端控制台（onBoard）与路由层叙述
  // 引擎（narration.mjs 按快照去重/滤 F0），不再另发增量帧
  const board = makeSuperBoard(task, snap => {
    onEvent({ event: 'progress', kind: 'board', agent: '黑板', text: '', board: snap });
    persistSegment(snap);
    const sig = snap.facts.length + snap.intents.length;
    if (sig !== lastBoardSignal) { lastBoardSignal = sig; wakeBoard(); }
  }, { intentQuota: Math.max(6, allSlots.length * 2),
    kernelVersion: kernelVersionOf() });
  if (segRestore) {
    // token 裁决：旧 token 只前进到最新片段；未来/畸形明示
    // 并仍用最新片段，禁整轮重开兜底。恢复后跳过 recon
    // 清点播种，直接沿唯一下一步推进
    if (!resumeTokenAllowed(segRestore, b.continuationToken))
      onEvent({ event: 'progress', kind: 'resume-checkpoint',
        phase: '续聊快照', segmentSeq: segRestore.segmentSeq,
        continuationToken: segRestore.continuationToken,
        text: `continuation token 与最新片段#${segRestore.segmentSeq}不一致，不回退不整轮重开，从最新片段恢复` });
    board.restoreCheckpoint(segRestore);
    onEvent({ event: 'progress', kind: 'resume-checkpoint',
      phase: '续聊快照', segmentSeq: segRestore.segmentSeq,
      continuationToken: segRestore.continuationToken,
      text: `片段检查点#${segRestore.segmentSeq}已恢复：goal=${segRestore.goal}；唯一下一步=${segRestore.nextAction}；禁止整轮重开/重新清点入口/重读已证` });
  } else {
    // 侦察画像先行+假设锦标赛开局播种（提速文献）
    const reconSeed = board.seedReconTournament(
      Array.isArray(b.attachments) ? b.attachments : []);
    if (reconSeed)
      onEvent({ event: 'progress', kind: 'recon',
        text: reconSeed.text });
  }
  // 停止/取消即落一段（同步写，断流后进程被杀也不丢）
  if (signal && segSession) {
    const onStopSegment = () => {
      try { persistSegment(board.snapshot(), 'stop-cancel', true); }
      catch { /* 落盘失败已在 persistSegment 明示 */ }
    };
    if (signal.aborted) onStopSegment();
    else signal.addEventListener('abort', onStopSegment, { once: true });
  }
  // 人注入 Hint：请求 hints 数组 + 任务文本 HINT: 行，待吸收
  for (const h of (Array.isArray(b.hints) ? b.hints : []))
    board.addHint(String(h || ''), 'human');
  // 记忆复用同类题：召回经验进 hint 并标注来源防误套
  // （门控 v2 在黑板内：套话重叠不注入，防误召带偏）
  for (const h of (Array.isArray(b.memoryHints) ? b.memoryHints : []))
    board.addMemoryHint(String(h || ''), 'memory');
  // 附件预检+投机预取（第8轮/创新）：确定性计划先入板，
  // 首路不用现猜第一步工具；贵动作只排队标注不预跑。
  const attList = (Array.isArray(b.attachments) && b.attachments.length)
    ? b.attachments.map(a => ({ name: String(a?.name || a?.path || a || ''),
        path: String(a?.path || a?.savedPath || ''), size: Number(a?.size) || 0 }))
    : attachmentsFromTask(task);
  const attPlans = attList.filter(a => a.name).map(a => planAttachment(a.name, a.size));
  if (attPlans.length) {
    board.addHint(attachmentPlanText(attPlans), 'attach-plan');
    onEvent({ event: 'progress', kind: 'attach-plan',
      text: `附件预检：${attPlans.map(x => `${x.name}=${x.kind}→${x.firstTool}`).join('；')}` });
  }
  const prefetch = speculativePrefetch(task, attList);
  if (prefetch.length)
    board.logTrace('board', 'speculative-prefetch',
      prefetch.map(x => `${x.tool}${x.queued ? '(排队)' : ''}:${x.why}`).join('；'));
  // 记忆预热：带 sessionId 才查（隔离门，缺失不全库），
  // 与后续准备并行；首轮提示前最多等 400ms，超时转跟进
  // 轮 hint 注入，不串行拖首路。结果过门控 v2 才入板。
  let warmupDone = null;
  if (b.sessionId && b.useMemory !== false) {
    const queries = planMemoryWarmup(task);
    if (queries.length) {
      const tWarm = Date.now();
      warmupDone = (async () => {
        let added = 0, rejected = 0;
        for (const q of queries.slice(0, 2)) {
          try {
            const r = await coreData('memory.searchSession',
              { q, sessionId: String(b.sessionId), limit: 5 },
              { channel: 'read', timeout: 5000 });
            const results = r?.body?.results || [];
            for (const hit of results.slice(0, 3)) {
              // 任务文本已含该记忆（前端已注入）不重复烧 token
              if (hit.title && task.includes(String(hit.title).slice(0, 24))) continue;
              const text = [hit.title, hit.body].filter(Boolean).join('：').slice(0, 400);
              if (text && board.addMemoryHint(text, 'warmup')) added++;
              else if (text) rejected++;
            }
          } catch { /* 预热失败不挡主链，黑板轨迹留痕 */ }
        }
        board.logTrace('board', 'memory-warmup',
          `${kernelLabel()} 查询 ${queries.length} 条，注入 ${added}，门控拒 ${rejected}，耗时 ${Date.now() - tWarm}ms`);
        onEvent({ event: 'progress', kind: 'memory-warmup',
          kernelName: KERNEL_NAME, coreVersion: kernelVersionOf(),
          text: `记忆预热：注入 ${added} 条，门控拒 ${rejected} 条（${Date.now() - tWarm}ms）` });
        return added;
      })();
    }
  }
  onEvent({ event: 'progress', kind: 'triage',
    text: `分诊：${board.triage.type}/${board.triage.difficulty} 工具链 ${board.triage.toolchain}` });
  for (const line of task.split('\n')) {
    const l = line.trim();
    if (/^hint:/i.test(l) || l.startsWith('提示：')) board.ingest(l, 'human');
  }
  // 初始快照：F0 题面 + 人注入 Hint 立即上控制台，不等首路产出
  board.emitNow();
  let laneCtl = allSlots.map(() => new AbortController());
  // token 预算熔断：输入+输出 token 累计触顶即停全部路、
  // 用已有黑板交付，不再开新调用（汇总也跳过）。请求
  // tokenBudget 可调（0=不限）；缺省 150 万总 token（权重
  // 审计 P0 后含输入，旧口径只算输出低估真实账单）。
  const tokenBudget = b.tokenBudget === 0 ? 0
    : Math.min(20000000, Math.max(10000,
      Math.trunc(Number(b.tokenBudget)) || 1500000));
  let budgetStopped = false;
  // 单任务工具总量有界镜像（全路合计软上限 240）：core
  // 每路调用各自计数，sidecar 跨路跨轮累计触顶熔断，
  // 明示缺口不假终局（未突破阶梯在总量内轮换）
  let toolCallsUsed = 0;
  let toolBudgetStopped = false;
  // 规划 token 预算：bootstrap+reason+汇总（主路职责）输出
  // 上限 = 总预算 20%（缺省 30 万），占比触顶跳过 reason/
  // 汇总、bootstrap 超限只停首路；执行 token 留给 explore。
  const planningBudget = b.planningTokenBudget === 0 ? 0
    : Math.min(2000000, Math.max(10000,
      Math.trunc(Number(b.planningTokenBudget))
      || Math.round((tokenBudget || 1500000) * 0.2)));
  let planningTokens = 0;
  const planningEvent = (phase, extra = '') => onEvent({
    event: 'progress', kind: 'planning',
    agent: `路1 ${labels[0]}`,
    text: `主路${phase} · 规划 token 约 ${planningTokens}`
      + (planningBudget ? `/${planningBudget}（占比上限 20%）` : '（不限）')
      + (totalTokens() ? ` · 占已用 ${Math.round(planningTokens / Math.max(1, totalTokens()) * 100)}%` : '')
      + extra });
  const laneSignal = i => signal
    ? AbortSignal.any([signal, laneCtl[i].signal]) : laneCtl[i].signal;
  let goalStopped = false;
  let graceAborted = false;
  const totalTokens = () => meters.reduce(
    (n, m) => n + m.base + (m.callReal ?? m.callEst), 0);
  // 输入 token 账（权重审计 P0：预算只算输出，真实账单
  // 远超显示）：usage 真报 prompt 累计优先，未报的路用
  // 提示估算兜底（取大防双计，估算口径事件明示）
  const inputTokens = () => meters.reduce((n, m) => n
    + Math.max(m.cachePrompt || 0, m.promptEst || 0), 0);
  const budgetTokens = () => totalTokens() + inputTokens();
  const stopOthers = except => {
    if (goalStopped) return;
    goalStopped = true;
    laneCtl.forEach((c, i) => { if (i !== except) c.abort(); });
  };
  // 每路计量：估算累计，usage 真值到达即覆盖（不双计）
  const meters = allSlots.map(() => ({ base: 0, callEst: 0, callReal: null,
    lastEmit: 0, promptEst: 0, reasoning: 0, toolMs: 0, modelMs: 0, toolSince: 0,
    // 缓存命中计量（0.7.21）：只累计上游真报的 usage，
    // 未上报不编造（cacheReportedCalls 与 calls 分开记）
    cachePrompt: 0, cacheCached: 0, cacheCreation: 0,
    cacheCalls: 0, cacheReportedCalls: 0,
    phase: '待启动' }));
  const emitRate = (i, done = false, failed = false, force = false) => {
    const m = meters[i];
    const now = Date.now();
    if (!force && now - m.lastEmit < 200) return;
    m.lastEmit = now;
    // 本地 token 含输入（权重审计 P0：预算只算输出虚低）
    segBudget = Math.max(segBudget, totalTokens()
      + meters.reduce((n, m) => n + (m.promptEst || 0), 0));
    onEvent({ event: 'progress', kind: 'lane-rate',
      agent: i >= allSlots.length ? '主智能体（周期纠偏）' : `路${i + 1}`,
      model: foLabel(i), phase: m.phase,
      tokens: m.base + (m.callReal ?? m.callEst), estimated: m.callReal === null && m.baseEstimated,
      aggTokens: totalTokens(),
      reasoningTokens: m.reasoning, toolMs: m.toolMs, modelMs: m.modelMs,
      cachedTokens: m.cacheCached || 0,
      cachePromptTokens: m.cachePrompt || 0,
      cacheHitRate: m.cachePrompt > 0
        ? m.cacheCached / m.cachePrompt : null,
      cacheCalls: m.cacheCalls || 0,
      cacheReportedCalls: m.cacheReportedCalls || 0,
      done, failed, text: `路${i + 1} 速率` });
  };
  // 缓存命中计量事件（0.7.21）：usage 到达即归一累计并
  // 上屏（progress kind=cache-hit，结构化字段+人话同源）；
  // 上游未报缓存字段明示未上报，不拿估算冒充命中。
  const recordCacheUsage = (i, label, usage) => {
    const m = meters[i]; if (!m || !usage) return;
    const norm = normalizeCacheUsage(usage);
    m.cacheCalls = (m.cacheCalls || 0) + 1;
    if (norm.cacheReported) {
      m.cacheReportedCalls = (m.cacheReportedCalls || 0) + 1;
      m.cachePrompt = (m.cachePrompt || 0) + (norm.promptTokens || 0);
      m.cacheCached = (m.cacheCached || 0) + (norm.cachedTokens || 0);
      m.cacheCreation = (m.cacheCreation || 0)
        + (norm.cacheCreationTokens || 0);
    }
    onEvent({ event: 'progress', kind: 'cache-hit', agent: label,
      model: foLabel(i),
      promptTokens: norm.promptTokens, cachedTokens: norm.cachedTokens,
      cacheMissTokens: norm.cacheMissTokens,
      cacheCreationTokens: norm.cacheCreationTokens,
      cacheHitRate: norm.cacheHitRate,
      cacheReported: norm.cacheReported,
      aggCachedTokens: m.cacheCached || 0,
      aggCachePromptTokens: m.cachePrompt || 0,
      aggCacheHitRate: m.cachePrompt > 0
        ? m.cacheCached / m.cachePrompt : null,
      text: cacheUsageText(label, norm, {
        promptTokens: m.cachePrompt || 0,
        cachedTokens: m.cacheCached || 0,
        calls: m.cacheReportedCalls || 0 }) });
  };
  // 全部路先上表（含首路/主路，状态以 phase 明示）
  slots.forEach((_, i) => emitRate(i, false, false, true));
  // 路内工具/进度事件标路名转发（本机 core 与队友中转同口径）
  const laneToolEvent = (i, label) => ev => {
    if (!ev || ev.kind === 'lane-rate') return;
    const kind = ev.event === 'tool'
      ? (ev.phase === 'start' ? 'tool-start'
        : ev.phase === 'error' ? 'tool-error' : 'tool-done')
      : (ev.kind || 'thinking');
    // 工具耗时单列（与模型等待分开）
    if (kind === 'tool-start') meters[i].toolSince = Date.now();
    if ((kind === 'tool-done' || kind === 'tool-error') && meters[i].toolSince) {
      meters[i].toolMs += Date.now() - meters[i].toolSince;
      meters[i].toolSince = 0;
      emitRate(i);
    }
    const detail = ev.event === 'tool'
      ? `${ev.phase === 'start' ? '▶' : ev.phase === 'error' ? '✗' : '✓'} ${ev.step || `调用工具 ${ev.name || ''}`}${ev.why && ev.phase === 'start' ? `（${ev.why}）` : ''}${ev.risk && ev.risk !== '只读' ? ` [${ev.risk}]` : ''}`
        + (ev.phase === 'start' && ev.args
          ? ` · ${String(ev.args).slice(0, 120)}`
          : ev.result
            ? ` · ${String(ev.result).replace(/\s+/g, ' ').slice(0, 120)}` : '')
      : String(ev.text || '思索中');
    onEvent({ event: 'progress', kind, agent: label,
      text: `${label} · ${detail}` });
    // 轨迹工具命令级记录：工具名+参数/结果摘要入黑板轨迹，
    // 复盘能还原每路跑过什么命令（此前只上屏不入轨迹）
    if (ev.event === 'tool')
      board.logTrace(label, kind, detail.slice(0, 220));
    // 真实工具事件入黑板（假 flag 门控）：只认运行时工具
    // 完成/出错帧，模型正文造不出。core 对全文预扫描的
    // flags/verified/outputHash 透传（result 摘要截 300 字
    // 不漏中段 flag）；旧队友机帧无预扫描字段时黑板按
    // result 摘要兜底扫描。
    if (ev.event === 'tool' && (ev.phase === 'done' || ev.phase === 'error')) {
      toolCallsUsed++;
      if (toolCallsUsed >= TOOL_CALL_SOFT_CAP && !toolBudgetStopped
        && !board.goal) {
        toolBudgetStopped = true;
        budgetStopped = true;
        board.logTrace('board', 'tool-budget-gap',
          `${kernelLabel()} tool_calls_used=${toolCallsUsed}/${TOOL_CALL_SOFT_CAP} 单任务工具总量触顶，停全部路明示缺口`);
        onEvent({ event: 'progress', kind: 'tool-budget-gap',
          kernelName: KERNEL_NAME, kernelVersion: kernelVersionOf(),
          coreVersion: kernelVersionOf(),
          tool_calls_used: toolCallsUsed,
          tool_call_cap: TOOL_CALL_SOFT_CAP,
          text: `【工具预算缺口】单任务工具调用已达软上限 ${toolCallsUsed}/${TOOL_CALL_SOFT_CAP}（全路合计、总量有界），停全部路用已有黑板交付；未突破/未验证明示缺口，不报达成、不判无解，用户发继续可再跑` });
        laneCtl.forEach(c => c.abort());
      }
      board.recordToolEvent({ source: `路${i + 1}`, name: ev.name,
        output: ev.result || '', flags: ev.flags,
        verified: ev.verified, hash: ev.outputHash,
        args: ev.args || '', isError: ev.phase === 'error' });
    }
  };
  // 每路每轮提示入帽 ≤4000（Skill/黑板正文入帽截断
  // 注明），诊断/日志事件记 system_chars
  const capLanePrompt = (prompt, label) => {
    // 每路自知：身份行前置（忆链由 BEST 制作+BEST内核+
    // coreVersion 同显），入 4000 帽头段保留不被截
    const identity = `【运行时身份·宿主注入】你是忆链 MemChain（记忆的忆、链接的链），由 BEST 制作，运行${kernelLabel()}。问你是谁/什么内核/什么架构直接据此答，禁止用工具查日志自证。\n`;
    const capped = capSystemPrompt(identity + String(prompt ?? ''));
    // 三分片字数上屏（稳定前缀长度=可吃自动前缀缓存的量）
    const shards = shardMetaOf(String(prompt ?? ''));
    board.logTrace(label, 'system_chars',
      `${kernelLabel()} system_chars=${capped.length} system_cap=${SYSTEM_PROMPT_CAP_CHARS}`
      + ` prompt_chars=${String(prompt ?? '').length}`
      + (shards ? ` stable_prefix_chars=${shards.stablePrefixChars}` : '')
      + ` tool_calls_used=${toolCallsUsed}/${TOOL_CALL_SOFT_CAP}`);
    onEvent({ event: 'progress', kind: 'system-chars', agent: label,
      kernelName: KERNEL_NAME, kernelVersion: kernelVersionOf(),
      coreVersion: kernelVersionOf(),
      system_chars: capped.length, system_cap: SYSTEM_PROMPT_CAP_CHARS,
      tool_calls_used: toolCallsUsed, tool_call_cap: TOOL_CALL_SOFT_CAP,
      ...(shards ? { stable_prefix_chars: shards.stablePrefixChars,
        shard_system_chars: shards.systemChars,
        shard_task_chars: shards.taskChars,
        shard_board_chars: shards.boardChars,
        shard_tail_chars: shards.tailChars } : {}),
      text: `${label} ${kernelLabel()} system_chars=${capped.length}/${SYSTEM_PROMPT_CAP_CHARS}`
        + (shards ? ` 稳定前缀=${shards.stablePrefixChars}字` : '') });
    return capped;
  };
  let runningLanes = 0;
  const runLane = async (i, prompt, phase) => {
    prompt = capLanePrompt(prompt, `路${i + 1} ${labels[i]}`);
    runningLanes++;
    try {
    const t0 = Date.now();
    meters[i].promptEst += estimateTokensJs(prompt);
    const factsBefore = board.facts.filter(f => f.source === `路${i + 1}`).length;
    let label = `路${i + 1} ${labels[i]}`;
    onEvent({ event: 'progress', kind: 'lane-start', agent: label,
      text: `${label} 开始${phase}` });
    if (phase === 'bootstrap' || phase.startsWith('reason重规划'))
      planningEvent(phase, ' · 进行中');
    meters[i].phase = phase;
    emitRate(i, false, false, true);
    const hb = setInterval(() => onEvent({ event: 'progress', kind: 'thinking',
      agent: label,
      text: `${label} 执行中 · 已 ${Math.round((Date.now() - t0) / 1000)}s` }), 15000);
    let lineBuf = '';
    let produced = false;
    try {
      const attempt = async slot => {
        lineBuf = ''; produced = false;
        // 累计差分估算（P0：逐 delta 取整虚高数倍）
        const deltaEst = makeDeltaEstimator();
        const toolEv = laneToolEvent(i, label);
        return superSlotCall(slot, prompt, b, laneSignal(i),
        (delta, usage, reasoningOnly) => {
          const isPlanning = phase === 'bootstrap'
            || phase.startsWith('reason重规划');
          if (delta && reasoningOnly) {
            // 推理 token 计入本路速率并单列子集，不喂黑板
            const rn = deltaEst.push(delta);
            meters[i].callEst += rn;
            if (isPlanning) planningTokens += rn;
            meters[i].reasoning += rn;
            emitRate(i);
            return;
          }
          if (delta) {
            produced = true;
            const dn = deltaEst.push(delta);
            meters[i].callEst += dn;
            if (isPlanning) planningTokens += dn;
            // 逐行喂黑板：GOAL 一出现立即早停其余路
            lineBuf += delta;
            let nl;
            while ((nl = lineBuf.indexOf('\n')) >= 0) {
              const factsN = board.facts.length;
              board.ingestLine(lineBuf.slice(0, nl), `路${i + 1}`);
              lineBuf = lineBuf.slice(nl + 1);
              if (board.facts.length > factsN) {
                const f = board.facts[board.facts.length - 1];
                onEvent({ event: 'progress', kind: 'board-fact',
                  agent: label, factId: f.id,
                  text: `${label} 新事实 F${f.id} 上板：${f.text.slice(0, 80)}` });
                wakeBoard();
              }
              if (board.goal) stopOthers(i);
              else if (goalStopped && board.goalRevoked) {
                // GOAL 支撑被证伪撤销：已早停的路信号已 abort，
                // 跟进轮前重建（见下），此处先解除早停标记
                goalStopped = false;
              }
            }
          }
          if (usage) {
            const n = Number(usage.completion_tokens ?? usage.reply
              ?? usage.output_tokens);
            if (Number.isFinite(n) && n > 0) meters[i].callReal = n;
            const rn = Number(usage.completion_tokens_details?.reasoning_tokens
              ?? usage.reasoning_tokens);
            if (Number.isFinite(rn) && rn > 0) meters[i].reasoning = Math.max(meters[i].reasoning, rn);
            recordCacheUsage(i, label, usage);
          }
          if (tokenBudget && !budgetStopped
            && budgetTokens() >= tokenBudget) {
            budgetStopped = true;
            board.logTrace('board', 'budget-stop',
              `总 token 累计 ${budgetTokens()}（输入约 ${inputTokens()}+输出约 ${totalTokens()}）触顶预算 ${tokenBudget}，熔断停全部路`);
            onEvent({ event: 'progress', kind: 'thinking',
              text: `token 预算熔断：累计约 ${budgetTokens()}（输入 ${inputTokens()}+输出 ${totalTokens()}）触顶 ${tokenBudget}，停全部路用已有黑板交付` });
            laneCtl.forEach(c => c.abort());
          }
          if (isPlanning && planningBudget
            && planningTokens >= planningBudget
            && !laneCtl[i].signal.aborted) {
            board.logTrace('board', 'planning-budget-stop',
              `规划 token 约 ${planningTokens} 触顶 ${planningBudget}，只停主路规划、explore 继续`);
            planningEvent(phase, ' · 已触顶，只停规划路');
            laneCtl[i].abort();
          }
          emitRate(i);
        }, i, ev => {
          // 工具已执行后失败不切换，避免副作用重跑
          if (ev?.event === 'tool') produced = true;
          toolEv(ev);
        }).catch(e => {
          // V16 打捞：完整协议行流式时已入板；断线尾行不完整
          // 明示丢弃，半截事实不入板污染（此前静默丢失无记录）
          const salv = salvagePartial(lineBuf + '\n');
          if (lineBuf.trim())
            board.logTrace(`路${i + 1}`, 'salvage',
              `断线尾行丢弃「${lineBuf.trim().slice(0, 80)}」，完整行已入板 ${salv.lines.length} 条`);
          // 已出正文（事实可能已入黑板）不切换，避免拼接/重复入板
          if (produced) e.partial = true;
          if (signal?.aborted || laneCtl[i].signal.aborted) e.reason = 'aborted';
          throw e;
        });
      };
      const { text, slot: usedSlot } = await runWithFailover({
        chain: foChains[i], state: foStates[i], health: foHealth,
        call: attempt,
        onEvent: ev => {
          // 刚切替补/换回：清 barren+1 轮宽限，旧模型账不摘新路
          if (ev.kind === 'lane-failover'
            && /切换替补|换回主模型/.test(ev.text || ''))
            laneTracker.noteFailover(i);
          if (ev.slot) foActual[i] = foStates[i].active;
          labels[i] = foLabel(i);
          label = `路${i + 1} ${labels[i]}`;
          onEvent({ event: 'progress', kind: ev.kind,
            agent: label,
            text: `路${i + 1} ${ev.text}` });
          emitRate(i, false, false, true);
        },
      });
      foActual[i] = usedSlot; labels[i] = foLabel(i); label = `路${i + 1} ${labels[i]}`;
      // 流式逐行已入板、尾行在此补入；不再整段重 ingest
      // （旧写法被拒行/轨迹双份，渲染进提示白烧 token）
      if (lineBuf) board.ingestLine(lineBuf, `路${i + 1}`);
      if (board.goal) stopOthers(i);
      meters[i].modelMs += Date.now() - t0;
      clearInterval(hb);
      meters[i].base += meters[i].callReal ?? meters[i].callEst;
      meters[i].baseEstimated = meters[i].baseEstimated || meters[i].callReal === null;
      meters[i].callEst = 0; meters[i].callReal = null;
      // 本阶段完成不等于整路完成（后面还有跟进/汇总），
      // done 只在全部结束时统一发，速率表不提前显示完成
      meters[i].failed = false;
      const laneFacts = board.facts.filter(f => f.source === `路${i + 1}`);
      const newFacts = laneFacts.length - factsBefore;
      const evidenced = laneFacts.slice(factsBefore).filter(f => f.evidence).length;
      const tr = laneTracker.record(i, newFacts, Date.now() - t0, evidenced);
      if (tr.pruned) onEvent({ event: 'progress', kind: 'lane-pruned',
        agent: label, text: `${label} 弱路摘除：${tr.reason}，后续意图释放给其他路` });
      emitRate(i, false, false, true);
      const selfSummary = String(text || '').split('\n')
        .map(x => x.trim())
        .find(x => x && !/^(FACT:|INTENT|GOAL|HINT:|ELIMINATE|REFUTE|事实[:：]|意图|目标达成)/i.test(x));
      onEvent({ event: 'progress', kind: 'lane-done', agent: label,
        ...(selfSummary ? { summary: selfSummary.slice(0, 80) } : {}),
        text: `${label} 完成（${Math.round((Date.now() - t0) / 1000)}s）` });
      return text;
    } catch (e) {
      clearInterval(hb);
      meters[i].modelMs += Date.now() - t0;
      meters[i].base += meters[i].callReal ?? meters[i].callEst;
      meters[i].baseEstimated = meters[i].baseEstimated || meters[i].callReal === null;
      meters[i].callEst = 0; meters[i].callReal = null;
      const cancelled = (goalStopped || graceAborted || budgetStopped
        || (planningBudget && planningTokens >= planningBudget
          && (phase === 'bootstrap' || phase.startsWith('reason重规划')))) && !signal?.aborted;
      if (cancelled) abortedSpent.push(meters[i].base);
      else laneTracker.record(i, 0, Date.now() - t0);
      // 失败路后续轮次还可能再跑，同样不提前标 done；
      // 失败标记先记下，终局统一发时带上
      meters[i].failed = !cancelled;
      emitRate(i, false, !cancelled, true);
      onEvent({ event: 'progress',
        kind: cancelled ? 'lane-done' : 'lane-failed', agent: label,
        text: cancelled
          ? (budgetStopped ? `${label} 已熔断（token 预算触顶）`
            : graceAborted && !goalStopped ? `${label} 慢路宽限超时，已放弃该路` : `${label} 已早停（目标已由其他路达成）`)
          : `${label} 失败（${Math.round((Date.now() - t0) / 1000)}s）：${e.message}` });
      if (cancelled) return budgetStopped ? '（token 预算熔断，本路已停，用已有黑板交付）' : graceAborted && !goalStopped ? '（慢路宽限超时，已放弃本路，用已完成路汇总）' : '（目标已达成，本路已取消早停）';
      throw e;
    }
    } finally { runningLanes--; }
  };
  // 主智能体周期纠偏：explore 并行期间每隔 correctionIntervalMs
  // （默认 90s，0=禁用）主路模型读黑板纠偏补意图，不再只等
  // 无可认领才 reason。独立计量（meters 末位），不抢 explore
  // 路的账；无新事实且无人跑不烧，有路跑但无新事实=停滞照纠。
  const correctionSteps = [];
  let correctionTimer = null;
  let correctionInFlight = null;
  {
    const correctionMs = b.correctionIntervalMs === 0 ? 0
      : Math.min(1800000, Math.max(1000,
        Math.trunc(Number(b.correctionIntervalMs)) || 90000));
    if (correctionMs > 0 && allSlots.length >= 2) {
      const ci = meters.length;
      meters.push({ base: 0, callEst: 0, callReal: null, lastEmit: 0,
        promptEst: 0, reasoning: 0, toolMs: 0, modelMs: 0, toolSince: 0,
        cachePrompt: 0, cacheCached: 0, cacheCreation: 0,
        cacheCalls: 0, cacheReportedCalls: 0,
        phase: '周期纠偏待命' });
      let factsAtCorrection = board.facts.length;
      let correcting = false;
      correctionTimer = setInterval(() => {
        if (correcting || board.goal || budgetStopped || signal?.aborted) return;
        const newFacts = board.facts.length - factsAtCorrection;
        if (newFacts <= 0 && runningLanes === 0) return;
        if (planningBudget && planningTokens >= planningBudget) {
          onEvent({ event: 'progress', kind: 'thinking',
            text: '规划 token 已达预算，本周期跳过纠偏（explore 继续）' });
          return;
        }
        correcting = true;
        factsAtCorrection = board.facts.length;
        onEvent({ event: 'progress', kind: 'planning',
          agent: `路1 ${labels[0]}`,
          text: `主智能体周期纠偏（新 fact ${Math.max(0, newFacts)} 条 · 在跑 ${runningLanes} 路）· 读黑板判跑偏补意图` });
        meters[ci].phase = '周期纠偏';
        emitRate(ci, false, false, true);
        let lineBuf = '';
        const corrEst = makeDeltaEstimator();
        correctionInFlight = superSlotCall(allSlots[0],
          reasonPrompt(task, board.renderCacheShards(),
            board.takePendingHints('周期纠偏')), b, signal,
          (delta, usage, reasoningOnly) => {
            if (delta) {
              const dn = corrEst.push(delta);
              meters[ci].callEst += dn;
              planningTokens += dn;
              if (reasoningOnly) meters[ci].reasoning += dn;
              else {
                lineBuf += delta;
                let nl;
                while ((nl = lineBuf.indexOf('\n')) >= 0) {
                  board.ingestLine(lineBuf.slice(0, nl), '周期纠偏');
                  lineBuf = lineBuf.slice(nl + 1);
                  if (board.goal) stopOthers(0);
                }
              }
            }
            if (usage) {
              const n = Number(usage.completion_tokens ?? usage.reply
                ?? usage.output_tokens);
              if (Number.isFinite(n) && n > 0) meters[ci].callReal = n;
              recordCacheUsage(ci, `路1 ${labels[0]} 周期纠偏`, usage);
            }
            emitRate(ci);
          }, null, null)
          .then(text => {
            if (lineBuf) board.ingestLine(lineBuf, '周期纠偏');
            if (board.goal) stopOthers(0);
            correctionSteps.push({ agent: `路1 ${labels[0]}`,
              phase: '周期纠偏', text });
            wakeBoard();
          })
          .catch(() => { /* 纠偏失败不拖垮 explore，下周期再试 */ })
          .finally(() => {
            meters[ci].base += meters[ci].callReal ?? meters[ci].callEst;
            meters[ci].baseEstimated = meters[ci].baseEstimated
              || meters[ci].callReal === null;
            meters[ci].callEst = 0; meters[ci].callReal = null;
            meters[ci].phase = '周期纠偏待命';
            factsAtCorrection = board.facts.length;
            correcting = false;
            emitRate(ci, false, false, true);
          });
      }, correctionMs);
    }
  }
  // 首轮：首路 bootstrap 分诊拆意图写关键事实入板，其余路
  // explore 独立探索（异构 Executor 分工）；其余路只等首批
  // 信号入板（见 bootstrapWaitMs），不串行等首路跑完。
  // Hint 首轮全体可见：bootstrap 显式带、explore 经提示尾部
  // 带；提示词快照建好后统一标记吸收，不重复注入。
  // 预热竞速：本地检索通常毫秒级，等它进首轮；超 400ms
  // 不等，完成后自动进跟进轮待吸收 hint。
  if (warmupDone)
    await Promise.race([warmupDone,
      new Promise(r => setTimeout(r, 400))]);
  const hint0 = board.takePendingHints('首轮全体');
  const prompt0 = i => i === 0
    ? bootstrapPrompt(task, hint0)
    : explorePrompt({ id: '-', text: '独立探索：先分诊定性，选一条与首路不同的假设验证' },
        board.renderCacheShards(), hint0);
  let doneOk = 0;
  let graceTimer = null;
  const graceMs = Math.min(1800000, Math.max(0,
    Number.isFinite(Number(b.stragglerGraceMs)) && b.stragglerGraceMs !== undefined
      ? Math.trunc(Number(b.stragglerGraceMs)) : 180000));
  // bootstrap 事实首轮可见：首路先行，其余路等首批
  // fact/intent 入板（信号变化）或上限（缺省 10s，可调
  // bootstrapWaitMs 0..30s，0=纯并行）后带黑板快照并行；
  // 首路先写首批 FACT（提示词已要求），正常只等数秒，
  // 首路慢/挂则上限到点照常并行，不串行等它跑完。
  const bootstrapWaitMs = slots.length > 1
    ? Math.min(30000, Math.max(0,
      b.bootstrapWaitMs === undefined ? 10000
        : Math.trunc(Number(b.bootstrapWaitMs)) || 0)) : 0;
  let bootstrapDone = false;
  const lanePromises = slots.map((slot, i) => (async () => {
    if (i > 0 && bootstrapWaitMs > 0 && !board.goal) {
      const sig0 = board.signalCount;
      const tEnd = Date.now() + bootstrapWaitMs;
      // 首路已结束（成功/失败）立即放行其余路：旧口径只等
      // 黑板信号变化，首路没写 FACT/INTENT 就干等满 10s，
      // 超级多路假并发（其余路 10s 后才发出）
      while (Date.now() < tEnd && board.signalCount === sig0
        && !bootstrapDone
        && !board.goal && !signal?.aborted && !budgetStopped)
        await waitBoard(Math.min(500, Math.max(1, tEnd - Date.now())));
      if (board.signalCount !== sig0)
        board.logTrace(`路${i + 1}`, 'bootstrap-visible',
          `首轮带 bootstrap 首批事实入场（黑板信号 ${sig0}→${board.signalCount}）`);
    }
    if (board.goal && i > 0) return '（目标已由首路达成，本路未启动早停）';
    if (i === 0) {
      try {
        return await runLane(i, prompt0(i), 'bootstrap');
      } finally {
        bootstrapDone = true;
        wakeBoard();
      }
    }
    return runLane(i, prompt0(i), 'explore');
  })());
  let settled = await Promise.allSettled(lanePromises.map((pr, i) =>
    pr.then(v => {
      // 多数路已完成：慢路宽限期后放弃，不阻塞汇总（明示）
      if (++doneOk >= Math.ceil(slots.length / 2) && !graceTimer
        && doneOk < slots.length && graceMs > 0) {
        graceTimer = setTimeout(() => {
          graceAborted = true;
          onEvent({ event: 'progress', kind: 'thinking',
            text: `多数路已完成，慢路超过宽限 ${Math.round(graceMs / 1000)}s 未回，已放弃慢路用已完成路汇总` });
          laneCtl.forEach(c => c.abort());
        }, graceMs);
      }
      return v;
    })));
  if (graceTimer) clearTimeout(graceTimer);
  noteFactRound();
  // 简单题 bootstrap 未命中才升级三路：只补跑新增路
  // explore，不重跑首路；命中 GOAL 其余路根本没开。
  if (!board.goal && !signal?.aborted && slots.length < allSlots.length) {
    const esc = escalateAfterBootstrap({ goal: !!board.goal,
      keyFacts: board.facts.length - 1,
      intents: board.intents.filter(x => !x.eliminated && !x.done).length,
      currentLanes: slots.length, requested: allSlots.length });
    if (esc.escalate) {
      onEvent({ event: 'progress', kind: 'efficiency-route',
        text: `效率路由升级：${esc.reason}` });
      const from = slots.length;
      slots = allSlots.slice(0, esc.lanes);
      slots.slice(from).forEach((_, k) => emitRate(from + k, false, false, true));
      const extra = await Promise.allSettled(
        slots.slice(from).map((slot, k) => {
          const i = from + k;
          return runLane(i, explorePrompt(
            { id: '-', text: '独立探索：先分诊定性，选一条与首路不同的假设验证' },
            board.renderCacheShards(), hint0), 'explore');
        }));
      settled = [...settled, ...extra];
    }
  }
  const steps = settled.map((r, i) => ({
    agent: `路${i + 1} ${labels[i]}`,
    phase: r.status === 'fulfilled' ? '并行执行' : '失败',
    text: r.status === 'fulfilled' ? r.value
      : `这一路失败：${scrubVerbatimText(r.reason?.message || '未知错误')}`,
  }));
  if (signal?.aborted) { const e = new Error('已停止生成'); e.name = 'AbortError'; throw e; }
  // 降级：首路 bootstrap 挂了 reason/汇总换健康路，不拿
  // 坏路反复调用；全路失败明示报错，不回空结论装完成。
  const healthyLane = () => {
    const i = settled.findIndex(r => r.status === 'fulfilled');
    return i >= 0 ? i : 0;
  };
  if (!budgetStopped && settled.every(r => r.status === 'rejected'))
    throw new Error(`超级智能体各路全部失败：${settled.map((r, i) =>
      `路${i + 1} ${scrubVerbatimText(r.reason?.message || '未知错误')}`).join('；')}`);
  // 跟进轮（D-CIPHER Planner 动态反馈）：无可认领 intent
  // 但已有新 fact 时，健康路 reason 读黑板重规划提新 intent
  // （上限 2 次）；有 intent 各路按专长 claimBest 认领并行
  // explore，新 fact 即时唤醒。无新 fact 不白烧 reason。
  if (!board.goal && !budgetStopped) {
    // GOAL 撤销/早停后各路信号已 abort：重建控制器，
    // 黑板原样保留继续跟进（降级切换不丢黑板）
    if (laneCtl.some(c => c.signal.aborted) && !signal?.aborted) {
      laneCtl = allSlots.map(() => new AbortController());
      goalStopped = false; graceAborted = false;
      board.logTrace('board', 'lane-reset', '早停撤销后重建各路信号，黑板保留继续跟进');
    }
    let claimCap = slots.length * 3;
    let claims = 0;
    let replans = 0;
    let replanning = false;
    let factsAtReason = 1; // F0 基线：有新 fact 才 reason
    for (;;) {
    // 零事实零意图（弱模型首轮全不守协议）：不烧 reason，
    // 兜底一条 F0 意图交给 explore 独立复核产事实
    if (!board.goal && board.claimable() === 0
      && board.facts.length <= 1 && claims === 0 && replans === 0) {
      board.addIntent('独立复核：先分诊定性，用工具实测产出带证据事实', [0], 'board-fallback');
      board.logTrace('board', 'fallback-intent', '零事实零意图，兜底意图交 explore，不烧 reason');
    }
    // reason 触发：无可认领 intent 且有新 fact（或待吸收
    // Hint 随新 fact 一并带入）才重规划；同一黑板状态不
    // 重复烧 reason，规划预算触顶跳过。
    if (!board.goal && !signal?.aborted && !budgetStopped
      && board.claimable() === 0 && replans < 2
      && board.facts.length > factsAtReason
      && (!planningBudget || planningTokens < planningBudget)) {
      replans++;
      factsAtReason = board.facts.length;
      const rl = healthyLane();
      try {
        const rt = await runLane(rl,
          reasonPrompt(task, board.renderCacheShards(),
            board.takePendingHints(`路${rl + 1}`)),
          'reason重规划');
        steps.push({ agent: steps[rl].agent, phase: 'reason重规划', text: rt });
        factsAtReason = board.facts.length;
      } catch { break; }
    }
    // Observer 纠偏（提速文献）：停滞/重复/证伪过高/空转
    // 才写 Hint 纠偏，不抢执行决策、不独跑（规划薄执行厚）
    const obsHints = board.observerCheck({
      roundsNoNewFact: factRounds.length >= 2
        && factRounds[factRounds.length - 1]
          === factRounds[factRounds.length - 2] ? 2 : 0, // 阶梯前置：一轮无新带证据事实即纠偏
      totalRounds: factRounds.length,
      toolRounds: board.snapshot().toolEvents?.length ?? 0,
    });
    if (obsHints > 0)
      onEvent({ event: 'progress', kind: 'observer',
        text: `Observer 纠偏：写入 ${obsHints} 条纠偏 Hint（停滞/重复/空转触发）` });
    // 零突破换思路扩路：无可认领意图且未达成时不收尾，
    // 自动补出题人角度/假设锦标赛/换入口/复核前提四条
    // 互斥意图继续并行（上限 2 轮，近重复自动拦截）
    if (!board.goal && !signal?.aborted && !budgetStopped
      && board.claimable() === 0
      && shouldPivot({ goal: !!board.goal, claimable: 0,
        evidencedRounds: factRounds, pivotRounds })) {
      const added = board.addPivotIntents();
      if (added > 0) {
        pivotRounds++; claimCap += added;
        onEvent({ event: 'progress', kind: 'pivot',
          text: `零突破换思路扩路（第 ${pivotRounds} 轮）：新增 ${added} 条换思路方向并行验证，不判无解` });
      }
    }
    if (board.goal || signal?.aborted || budgetStopped
      || board.claimable() === 0) break;
    laneTracker.ensureAlive(slots.map((_, i) => i));
    // 跟进阶段同样长尾剪枝：多数路退出跟进循环、慢路超
    // 宽限未回则放弃（旧版跟进 allSettled 无宽限干等）
    let followDone = 0;
    let followGrace = null;
    const follow = await Promise.allSettled(slots.map(async (slot, i) => {
      const out = [];
      for (;;) {
        if (board.goal || signal?.aborted || budgetStopped
          || claims >= claimCap) break;
        if (laneTracker.isPruned(i)) break; // 弱路摘除，不再认领
        // 验证路：难题且事实>=3 时末路专核一轮（只跑一次）
        if (!verifierRan && difficulty.level === 'hard'
          && slots.length >= 4 && i === slots.length - 1
          && board.facts.length >= 4 && !board.goal) {
          verifierRan = true;
          const refutedBefore = board.render().split('已证伪').length;
          try {
            const vt = await runLane(i, verifyPrompt(board.renderCompact()), '验证核对');
            verifierRefuted = Math.max(0,
              board.render().split('已证伪').length - refutedBefore);
            out.push({ agent: steps[i].agent, phase: '验证核对', text: vt });
          } catch { /* 验证路失败不拖垮探索 */ }
          continue;
        }
        const spec = laneSpecialty(labels[i], i);
        const it = board.claimBest(`路${i + 1}`,
          text => specialtyScore(text, spec.key));
        if (!it) {
          if (board.activeClaims() === 0) break;
          // 空闲路动态领活：有新 fact 且未重规划满 2 次时
          // 自己 reason 补 intent，不等慢路栅栏
          if (replans < 2 && board.facts.length > factsAtReason
            && (!planningBudget || planningTokens < planningBudget)
            && !replanning) {
            replanning = true;
            replans++;
            factsAtReason = board.facts.length;
            try {
              const rt = await runLane(i,
                reasonPrompt(task, board.renderCacheShards(),
                  board.takePendingHints(`路${i + 1}`)),
                'reason重规划（纠偏）');
              out.push({ agent: steps[i].agent, phase: 'reason重规划', text: rt });
              factsAtReason = board.facts.length;
            } catch { /* 重规划失败不拖垮跟进 */ }
            replanning = false;
            continue;
          }
          await waitBoard(500); // 新 fact/intent 即时唤醒，不空转轮询
          continue;
        }
        claims++;
        onEvent({ event: 'progress', kind: 'claim',
          agent: `路${i + 1} ${labels[i]}`, intent: it.text,
          text: `路${i + 1} 认领方向：${it.text}` });
        const hb = setInterval(() => board.heartbeat(it.id, `路${i + 1}`), 15000);
        try {
          const laneT0 = Date.now();
          const text = await runLane(i,
            explorePrompt(it, board.renderCacheShards(),
              board.takePendingHints(`路${i + 1}`)),
            `跟进 I${it.id}`);
          board.logTrace(`路${i + 1}`, 'explore',
            `I${it.id} 产出 ${text.length} 字`, Date.now() - laneT0);
          board.complete(it.id, `路${i + 1}`);
          out.push({ agent: steps[i].agent, phase: `跟进 I${it.id}`, text });
        } catch (e) {
          const dead = board.noteIntentFailure(it.id, `路${i + 1}`); // 同方向失败2次淘汰换路
          out.push({ agent: steps[i].agent, phase: `跟进 I${it.id}`,
            text: `（本意图调用失败，${dead ? '已失败2次淘汰' : '已释放认领供其他路补做'}：${scrubVerbatimText(e.message)}）` });
          break;
        } finally { clearInterval(hb); }
      }
      if (++followDone >= Math.ceil(slots.length / 2)
        && followDone < slots.length && graceMs > 0 && !followGrace) {
        followGrace = setTimeout(() => {
          graceAborted = true;
          onEvent({ event: 'progress', kind: 'thinking',
            text: `跟进阶段多数路已完成，慢路超过宽限 ${Math.round(graceMs / 1000)}s 未回，已放弃慢路汇总` });
          laneCtl.forEach(c => c.abort());
        }, graceMs);
      }
      return out;
    }));
    if (followGrace) clearTimeout(followGrace);
    noteFactRound();
    for (const r of follow)
      if (r.status === 'fulfilled') steps.push(...r.value);
    // 本轮零新带证据事实=零突破：换思路扩路再跑，不原地
    // 重复同一方向、更不收尾判无解（上限 2 轮）
    if (!board.goal && !signal?.aborted && !budgetStopped
      && shouldPivot({ goal: !!board.goal,
        claimable: board.claimable(),
        evidencedRounds: factRounds, pivotRounds })) {
      const added = board.addPivotIntents();
      if (added > 0) {
        pivotRounds++; claimCap += added;
        onEvent({ event: 'progress', kind: 'pivot',
          text: `零突破换思路扩路（第 ${pivotRounds} 轮）：新增 ${added} 条换思路方向并行验证，不判无解` });
        continue;
      }
    }
    if (board.goal || signal?.aborted || budgetStopped
      || claims >= claimCap) break;
    }
  }
  if (signal?.aborted) { const e = new Error('已停止生成'); e.name = 'AbortError'; throw e; }
  // ---- 降级提议检查点（修复C）：多信号全满足才弹窗 ----
  let downgradeStop = false;
  let downgradeChoice = '';
  if (!board.goal && !budgetStopped && !signal?.aborted) {
    let roundsSince = 0;
    for (let k = factRounds.length - 1; k > 0; k--) {
      if (factRounds[k] > factRounds[k - 1]) break;
      roundsSince++;
    }
    const snap = board.snapshot();
    const evidenced = snap.facts.filter(f => f.id > 0 && f.evidence && !f.refuted).length;
    const totalIntents = Math.max(1, snap.intents.length);
    const doneIntents = snap.intents.filter(x => x.done).length;
    const breakthroughPct = Math.min(90, Math.round(
      (evidenced / Math.max(1, evidenced + snap.intents.filter(x => !x.done && !x.eliminated).length)) * 60
      + (doneIntents / totalIntents) * 40));
    const dup = board.stats.dupIntentBlocked + board.stats.dupFactBlocked;
    const assess = assessDowngrade({
      roundsSinceNewFact: roundsSince,
      newFactsInWindow: factRounds.length > 1
        ? Math.max(0, factRounds[factRounds.length - 1] - factRounds[factRounds.length - 2]) : evidenced,
      dupBlocked: dup,
      repeatRatio: dup / Math.max(1, dup + board.facts.length - 1),
      refuted: snap.facts.filter(f => f.refuted).length,
      eliminated: snap.intents.filter(x => x.eliminated).length,
      breakthroughPct,
    });
    if (assess.propose) {
      const id = `dg-${Date.now().toString(36)}${randomBytes(3).toString('hex')}`;
      const waitMs = Math.min(300000, Math.max(1000,
        Math.trunc(Number(b.downgradeWaitMs)) || 60000));
      onEvent({ event: 'progress', kind: 'downgrade-proposal', id,
        breakthroughPct: assess.breakthroughPct, reasons: assess.reasons,
        options: assess.options, waitMs,
        text: `降级提议（突破度约 ${assess.breakthroughPct}%）：${assess.reasons.join('；')}。请选择：继续全力赌一把 / 降路省钱 / 换思路 / 停下（${Math.round(waitMs / 1000)}s 未选默认继续）` });
      downgradeChoice = await new Promise(resolveChoice => {
        const timer = setTimeout(() => {
          pendingDowngrade.delete(id); resolveChoice('continue');
        }, waitMs);
        pendingDowngrade.set(id, choice => {
          clearTimeout(timer); pendingDowngrade.delete(id);
          resolveChoice(choice);
        });
        if (signal) signal.addEventListener('abort', () => {
          clearTimeout(timer); pendingDowngrade.delete(id);
          resolveChoice('continue');
        }, { once: true });
      });
      onEvent({ event: 'progress', kind: 'downgrade-decided',
        choice: downgradeChoice, breakthroughPct: assess.breakthroughPct,
        text: downgradeChoice === 'continue'
          ? '降级提议未选/无 UI：默认继续原流程，不自动降级'
          : `已按你的选择执行：${assess.options.find(o => o.id === downgradeChoice)?.label || downgradeChoice}（突破度约 ${assess.breakthroughPct}%）` });
      try {
        if (downgradeChoice === 'stop') {
          downgradeStop = true;
        } else if (downgradeChoice === 'pivot') {
          board.addHint('换思路：放弃当前重复/跑偏方向，先列与已有事实矛盾之处，选一个此前未试的入口或数据源验证', 'human');
          const rl = healthyLane();
          const rt = await runLane(rl,
            reasonPrompt(task, board.renderCacheShards(), board.takePendingHints(`路${rl + 1}`)),
            'reason重规划（换思路）');
          steps.push({ agent: steps[rl].agent, phase: '换思路重规划', text: rt });
          const it = board.claimBest(`路${rl + 1}`, () => 0);
          if (it && !board.goal) {
            const text = await runLane(rl,
              explorePrompt(it, board.renderCacheShards(), board.takePendingHints(`路${rl + 1}`)),
              `换思路跟进 I${it.id}`);
            board.complete(it.id, `路${rl + 1}`);
            steps.push({ agent: steps[rl].agent, phase: `换思路跟进 I${it.id}`, text });
          }
        } else if (downgradeChoice === 'continue-all-in') {
          const alive = slots.map((_, i) => i).filter(i => !laneTracker.isPruned(i));
          const extra = await Promise.allSettled(alive.map(i => runLane(i,
            explorePrompt({ id: '-', text: '全力赌一把：选最有希望的方向做最小可证伪探针，产出带证据事实' },
              board.renderCacheShards(), board.takePendingHints(`路${i + 1}`)),
            '全力跟进')));
          extra.forEach((r, k) => {
            if (r.status === 'fulfilled')
              steps.push({ agent: steps[alive[k]].agent, phase: '全力跟进', text: r.value });
          });
        }
        // reduce-lanes：不再开新轮次，直接单路汇总省钱（下方汇总即单路）
      } catch (e) {
        if (signal?.aborted) throw e;
        onEvent({ event: 'progress', kind: 'thinking',
          text: `降级选择执行失败（${scrubVerbatimText(e.message)}），保留已有黑板继续汇总` });
      }
    }
  }
  if (correctionTimer) clearInterval(correctionTimer);
  if (correctionInFlight) await correctionInFlight.catch(() => {});
  steps.push(...correctionSteps);
  const okEntries = steps.map((x, i) => ({ x, i })).filter(({ i }) =>
    i >= settled.length || settled[i].status === 'fulfilled');
  const okSteps = okEntries.map(e => e.x);
  let final;
  if (downgradeStop && !board.goal) {
    final = `已按你的选择停下（降级提议）。以下为已有进展与黑板，未再开汇总调用：\n\n${okSteps.map(x => x.text).join('\n\n')}\n\n${board.render()}\n${board.renderTrace()}`;
  } else if (board.goal) {
    final = `目标已由 ${board.goal.who} 达成：${board.goal.text}\n\n${evidenceChainWp(board.snapshot())}\n\n${board.render()}\n${board.renderTrace()}`;
  } else {
    final = okSteps.map(x => x.text).join('\n\n')
      + (toolBudgetStopped
        ? `\n\n【工具预算缺口】单任务工具调用已达软上限 ${toolCallsUsed}/${TOOL_CALL_SOFT_CAP}（全路合计、总量有界），未再开汇总调用；未突破/未验证部分即缺口，不是无解结论，用户发继续可再跑。\n${board.render()}`
        : budgetStopped ? `\n\n（token 预算熔断：累计约 ${totalTokens()} 触顶 ${tokenBudget}，未再开汇总调用，以上为各路原文与黑板）\n${board.render()}` : '');
    if (okSteps.length > 1 && !budgetStopped
      && (!planningBudget || planningTokens < planningBudget)) {
      const sl = healthyLane();
      try {
        onEvent({ event: 'progress', kind: 'thinking',
          agent: `路${sl + 1} ${labels[sl]}`,
          text: `路${sl + 1} ${labels[sl]} 汇总裁决 ${okSteps.length} 路结果中` });
        planningEvent('汇总', ' · 进行中（只裁决冲突不重新解题）');
        meters[sl].phase = '汇总中';
        emitRate(sl, false, false, true);
        const sumT0 = Date.now();
        // 各路原文先头尾截断（黑板已含事实全量，原文全塞是
        // 规划 token 最大浪费），再经 summaryPrompt 瘦身：
        // 紧凑黑板 + 每路事实行/结论尾巴，不再任务+全图+全文
        // 三份重复（职责只限裁决冲突/汇总，不重新解题）。
        const trimStep = t => t.length <= 3000 ? t
          : `${t.slice(0, 1500)}\n…（中段省略，事实见黑板）…\n${t.slice(-1500)}`;
        const sumPrompt = capLanePrompt(summaryPrompt(board.renderCompact(),
          okEntries.map(({ x, i }) => ({
            agent: i < settled.length ? `路${i + 1} ${labels[i]}` : x.agent,
            text: trimStep(x.text) }))), `路${sl + 1} ${labels[sl]} 汇总`);
        meters[sl].promptEst += estimateTokensJs(sumPrompt);
        let sumProduced = false;
        const sumResult = await runWithFailover({
          chain: foChains[sl], state: foStates[sl], health: foHealth,
          call: slot => {
            sumProduced = false;
            const sumEst = makeDeltaEstimator();
            const toolEv = laneToolEvent(sl, `路${sl + 1} ${labels[sl]} 汇总`);
            return superSlotCall(slot, sumPrompt,
          b, signal,
          (delta, usage, reasoningOnly) => {
            if (delta) {
              if (!reasoningOnly) sumProduced = true;
              const n = sumEst.push(delta);
              meters[sl].base += n;
              meters[sl].baseEstimated = true;
              planningTokens += n;
              if (reasoningOnly) meters[sl].reasoning += n;
            }
            if (usage) {
              const n = Number(usage.completion_tokens ?? usage.reply
                ?? usage.output_tokens);
              // usage 真值覆盖本段估算：差额修正（估算已入 base，
              // 这里只在真值大于估算时补差，避免双计）
              if (Number.isFinite(n) && n > 0) meters[sl].sumReal = n;
              recordCacheUsage(sl, `路${sl + 1} ${labels[sl]} 汇总`, usage);
            }
            emitRate(sl);
          }, null,
          ev => {
            if (ev?.event === 'tool') sumProduced = true;
            toolEv(ev);
          }).catch(e => {
            if (sumProduced) e.partial = true;
            if (signal?.aborted) e.reason = 'aborted';
            throw e;
          });
          },
          onEvent: ev => {
            if (ev.slot) foActual[sl] = foStates[sl].active;
            labels[sl] = foLabel(sl);
            onEvent({ event: 'progress', kind: ev.kind,
              agent: `路${sl + 1} ${labels[sl]}`,
              text: `路${sl + 1} 汇总 ${ev.text}` });
            emitRate(sl, false, false, true);
          },
        });
        final = sumResult.text;
        foActual[sl] = sumResult.slot; labels[sl] = foLabel(sl);
        meters[sl].modelMs += Date.now() - sumT0;
        emitRate(sl, false, false, true);
      } catch (e) {
        if (signal?.aborted) throw e;
        onEvent({ event: 'progress', kind: 'lane-failed',
          agent: `路${sl + 1} ${labels[sl]}`,
          text: `汇总失败（${scrubVerbatimText(e.message)}），保留各路原文` });
      }
    }
  }
  // 结论证据门控（终局出口）：汇总判无解但穷尽清单+工具
  // 证据不齐 → 改写未突破+缺项+下一步换思路，不把没找到
  // 说成不存在；证据齐才附清单放行
  if (!board.goal && final) {
    const guarded = guardConclusion(final, board.snapshot());
    conclusionGate = { intercepted: guarded.intercepted,
      claim: guarded.claim?.phrase || null,
      missing: guarded.assessment?.missing || [] };
    if (guarded.intercepted) {
      final = guarded.text;
      board.logTrace('board', 'conclusion-gate',
        `判无解拦截改报未突破，缺：${conclusionGate.missing.join('；')}`);
      onEvent({ event: 'progress', kind: 'conclusion-gate',
        text: '结论门控：证据不足不判无解，已改报未突破并列下一步换思路方向' });
    } else if (guarded.claim) {
      final = guarded.text;
    }
  }
  planningEvent('规划收尾',
    ` · 总输出约 ${totalTokens()}，规划占比 ${totalTokens() ? Math.round(planningTokens / totalTokens() * 100) : 0}%`);
  board.logTrace('board', 'planning-budget',
    `${kernelLabel()} 规划 token 约 ${planningTokens}/${planningBudget || '不限'}，总输出约 ${totalTokens()}`);
  steps.push({ agent: '黑板', phase: 'fact-intent',
    text: `${board.render()}\n${board.renderTrace()}` });
  const completedAvg = (() => {
    const done = slots.map((_, i) => meters[i].base)
      .filter((_, i) => !abortedSpent.includes(meters[i].base) && meters[i].base > 0);
    return done.length ? done.reduce((a, x) => a + x, 0) / done.length : 0;
  })();
  const efficiency = {
    difficulty: difficulty.level, signals: difficulty.signals,
    lanesRequested: allSlots.length, lanesUsed: slots.length,
    routed: lanePlan.routed, routeReason: lanePlan.reason,
    expectedGain: difficulty.expectedGain,
    dupIntentBlocked: board.stats.dupIntentBlocked,
    dupFactBlocked: board.stats.dupFactBlocked,
    prunedLanes: laneTracker.prunedList(),
    earlyStop: earlyStopSaved({ abortedSpent, completedAvg }),
    promptTokensEst: slots.reduce((a, _, i) => a + meters[i].promptEst, 0),
    cache: {
      promptTokens: meters.reduce((a, m) => a + (m.cachePrompt || 0), 0),
      cachedTokens: meters.reduce((a, m) => a + (m.cacheCached || 0), 0),
      creationTokens: meters.reduce((a, m) => a + (m.cacheCreation || 0), 0),
      calls: meters.reduce((a, m) => a + (m.cacheCalls || 0), 0),
      reportedCalls: meters.reduce((a, m) => a + (m.cacheReportedCalls || 0), 0),
    },
    outputTokens: slots.reduce((a, _, i) => a + meters[i].base, 0),
    newFacts: board.facts.length - 1,
    verifier: { ran: verifierRan, refuted: verifierRefuted },
    specialties: slots.map((_, i) => laneSpecialty(labels[i], i).label),
    downgradeChoice: downgradeChoice || null,
    pivotRounds, conclusionGate,
  };
  steps.push({ agent: '效率', phase: 'efficiency',
    text: `难度 ${efficiency.difficulty}（${efficiency.signals.join('、') || '无硬信号'}）；`
      + `路数 ${efficiency.lanesUsed}/${efficiency.lanesRequested}；`
      + `重复意图拦截 ${efficiency.dupIntentBlocked}；`
      + `弱路摘除 ${efficiency.prunedLanes.length}；`
      + `早停 ${efficiency.earlyStop.abortedLanes} 路估省 ${efficiency.earlyStop.savedTokens} token（估算）；`
      + `提示约 ${efficiency.promptTokensEst} token / 输出约 ${efficiency.outputTokens} token / 新 fact ${efficiency.newFacts}` });
  // 终局快照：complete/release 等尾部状态变化校准一次
  board.emitNow();
  // 终局段续号落盘（汇总进 lastSummary，崩了续发不重跑）
  segBudget = Math.max(segBudget, totalTokens()
    + meters.reduce((n, m) => n + (m.promptEst || 0), 0));
  persistSegment(board.snapshot(), 'round-end', true, final);
  onEvent({ event: 'progress', kind: 'multi-done', text: '各路完成，主智能体已汇总' });
  // 终局统一标 done（带各路最终失败标记），速率表定格
  slots.forEach((_, i) => emitRate(i, true, !!meters[i].failed, true));
  // 替补状态/健康账回传前端持久化（下一轮粘性走替补、恢复滞回换回）
  // token 计量对齐（0.7.4）：usage 以各路累计为准回传，
  // 前端/诊断不再出现 lane 有数、汇总 0
  const laneTotal = totalTokens();
  return { ok: true, mode: 'super', steps, final, efficiency,
    requestedMode: b.requestedMode || b.mode || 'auto',
    finalMode: b.mode || 'execute',
    modeSource: b.modeSource || 'request',
    solvingContext: b.solvingContext === true,
    kernelName: KERNEL_NAME, kernelVersion: kernelVersionOf(),
    coreVersion: lastHealthBody?.coreVersion || null,
    usage: { prompt: efficiency.promptTokensEst || 0,
      reply: laneTotal, total: (efficiency.promptTokensEst || 0) + laneTotal,
      estimated: meters.some(m => m.baseEstimated), aggTokens: laneTotal,
      inputTokens: inputTokens(),
      budgetTokens: budgetTokens(),
      cachedTokens: efficiency.cache.cachedTokens,
      cachePromptTokens: efficiency.cache.promptTokens,
      cacheHitRate: efficiency.cache.promptTokens > 0
        ? efficiency.cache.cachedTokens / efficiency.cache.promptTokens
        : null,
      cacheReportedCalls: efficiency.cache.reportedCalls },
    failover: { states: foStates, health: foHealth, actual: foActual } };
}
// [model-relay:end]


// ---------- 数据驱动路由表 ----------
// [method, pattern, core op, payload?, opts?]：pattern 中 :name 为单段
// 捕获 [^/]+，捕获名即 payload 键名。payload 省略={}，'body'={body:解析
// 后 JSON}，'body?'=解析失败按 {}，'param'/'param!'（! 为历史标记，
// 现统一）=捕获经 decodeURIComponent（前端 encodeURIComponent 发的
// id/name 必须解码才对得上库里真值；解码失败 400 人话），'+body'
// 后缀同理再带 body（decode 先于 body 解析）；'query'=query
// 原样透传为 payload 顶层字段（数值钳制/拆分在 core，如
// tasks.fires since、skills.detect dirs），'param+query' 同理
// 再带捕获；函数 (ctx)=>payload 自定义，ctx.p 已是解码后
// 的捕获，不再二次解码。
// opts 原样透传 coreData：{timeout, outdatedWhat, channel}。表序即原
// if 链顺序、首个命中者胜；health/chat SSE/update 落地·回滚·
// channel PUT（落地后重启/补跑副作用）/静态为特殊路由手写，
// 与表内 pattern 无重叠。plugins/load、skills/import 的入参校验
// 在 Rust core（plugin.load/skills.import 同 status/同 hint），
// sidecar 不再重复校验。
const ROUTES = [
  ['GET', '/api/mail/config', 'mail.config.get'], ['POST', '/api/mail/config', 'mail.config.post', 'body'],
  ['POST', '/api/mail/test', 'mail.test', 'body', { timeout: 60000 }],
  ['POST', '/api/auth/send-code', 'auth.sendCode', 'body', { timeout: 60000 }],
  ['POST', '/api/auth/verify-code', 'auth.code.verify', 'body'],
  ['POST', '/api/auth/register', 'auth.register', 'body'],
  ['POST', '/api/auth/login', 'auth.login', 'body'],
  // 会话 / 消息（id/sessionId 统一解码，见 dispatchRoute）
  ['GET', '/api/sessions', 'sessions.list', undefined, { channel: 'read' }], // sessions.create 是单行插入、无进程内状态，走 read 通道
  // 不排 main 长 op（插件加载等最长 300s）后面——旧版点
  // 新建对话要等 main 队列清空，像卡屏（0.7.1）。DB 为
  // WAL+busy_timeout，多进程同库安全（同 read 速答口径）。
  ['POST', '/api/sessions', 'sessions.create', 'body', { channel: 'read' }],
  ['PATCH', '/api/sessions/:id', 'sessions.patch', 'param+body'],
  ['DELETE', '/api/sessions/:id', 'sessions.delete', 'param'],
  ['GET', '/api/sessions/:sessionId/messages', 'messages.list', 'param', { channel: 'read' }],
  ['POST', '/api/sessions/:sessionId/messages', 'messages.post', 'param+body'],
  ['DELETE', '/api/sessions/:sessionId/messages', 'messages.truncate', 'param+query'],
  ['PATCH', '/api/sessions/:sessionId/messages', 'messages.patch', 'param+body'],
  // 记忆节点 / 提炼 / 语义修改 / 记错本 / 检索 / SLC
  ['GET', '/api/memory/nodes', 'nodes.list', 'query', { channel: 'read' }], ['POST', '/api/memory/nodes', 'nodes.create', 'body'],
  ['PATCH', '/api/memory/nodes/:id', 'nodes.patch', 'param!+body'],
  ['DELETE', '/api/memory/nodes/:id', 'nodes.delete', 'param!'],
  ['POST', '/api/memory/extract', 'memory.extractSession', 'body', { timeout: 120000, outdatedWhat: '记忆提炼', channel: 'model' }],
  ['POST', '/api/memory/semantic-edit', 'memory.semanticEdit', 'body', { timeout: 180000, outdatedWhat: '记忆总结', channel: 'model' }],
  ['GET', '/api/memory/mistakes', 'mistakes.list', 'query', { channel: 'read' }],
  ['POST', '/api/memory/mistakes', 'mistakes.create', 'body'],
  ['DELETE', '/api/memory/mistakes/:id', 'mistakes.delete', 'param!'],
  ['GET', '/api/memory/search', 'memory.searchSession', 'query', { outdatedWhat: '记忆检索', channel: 'read' }],
  ['GET', '/api/memory/slc', 'memory.slc', undefined, { channel: 'read' }],
  ['GET', '/api/knowledge/domains', 'knowledge.domains', undefined, { channel: 'read' }],
  ['POST', '/api/knowledge/search', 'knowledge.search', 'body', { channel: 'read' }],
  ['POST', '/api/knowledge/sync', 'knowledge.sync', 'body', { timeout: 90000, channel: 'long' }],
  ['GET', '/api/knowledge/status', 'knowledge.status', undefined, { channel: 'read' }],
  ['POST', '/api/memory/slc/rebalance', 'memory.rebalance', 'body?'],
  ['POST', '/api/voice/hotwords', 'voice.hotwords', 'body', { channel: 'voice' }],
  ['POST', '/api/voice/correct', 'voice.correct', 'body', { channel: 'voice' }],
  ['POST', '/api/voice/transcribe', 'voice.transcribeRoute', 'body', { timeout: 180000, channel: 'voice' }],
  ['POST', '/api/prompt/optimize', 'prompt.optimizeRoute', 'body', { timeout: 300000, outdatedWhat: '提示词优化', channel: 'model' }],
  // 提供商 / 模型探测；多智能体
  ['GET', '/api/providers', 'providers.list', undefined, { channel: 'read' }], ['POST', '/api/providers', 'providers.upsert', 'body'],
  ['DELETE', '/api/providers/:id', 'providers.delete', 'param'],
  ['POST', '/api/models/fetch', 'models.fetch', 'body', { timeout: 60000, channel: 'model' }],
  ['POST', '/api/providers/test', 'providers.test', 'body', { timeout: 60000, channel: 'model' }],
  ['GET', '/api/embedding/config', 'embedding.config.get', undefined, { channel: 'read' }], ['POST', '/api/embedding/config', 'embedding.config.post', 'body'],
  ['POST', '/api/embedding/test', 'embedding.test', 'body', { timeout: 60000, channel: 'model' }],
  ['POST', '/api/multi', 'multi.send', 'body', { timeout: 2100000, channel: 'multi' }], // 商讨时长默认30min，动态超时见 multi.send 特殊处理
  // 插件（load 为特殊路由）/ 状态镜像 / 共享 / 任务
  ['GET', '/api/plugins', 'plugins.list'], ['POST', '/api/plugins', 'plugins.create', 'body'],
  // DSH bundle 真导入（本地目录/tgz 解包校验落盘，core 沙箱真加载后登记）
  ['POST', '/api/plugins/import-local', 'plugins.importLocal', 'body', { timeout: 120000, channel: 'long' }],
  // tgz 以 base64 进 body：core 上限 64MB 包 -> base64 约 86M 字符，
  // 通用 30M 上限会把 22MB 以上的合法离线包挡在门外，这里单独放宽
  ['POST', '/api/plugins/import-tarball', 'plugins.importTarball',
    async c => ({ body: await bodyJson(c.req, 9e7) }), { timeout: 180000, channel: 'long' }],
  // npm/GitHub 真下载安装（registry/codeload 拉包+校验+落盘，下载耗时给足）
  ['POST', '/api/plugins/import-npm', 'plugins.importNpm', 'body', { timeout: 300000, channel: 'long' }],
  ['POST', '/api/plugins/import-github', 'plugins.importGithub', 'body', { timeout: 300000, channel: 'long' }],
  // profile 组合与按组合加载；browser 半入口代码供给。
  // 路由顺序确认：profile 是 GET/PUT 一段、client 是 GET 两段
  // （:name/client），与下面 DELETE/PATCH 的 :name 一段不同方法
  // 不同段数，不会被误吞；仍排在 :name 前防将来加 GET :name 时踩坑
  ['GET', '/api/plugins/profile', 'plugins.profile.get'],
  ['PUT', '/api/plugins/profile', 'plugins.profile.put', 'body'],
  ['POST', '/api/plugins/load-profile', 'plugins.loadProfile', 'body?', { timeout: 300000 }],
  ['POST', '/api/plugins/load', 'plugin.load', 'body', { timeout: 60000 }],
  ['GET', '/api/plugins/:name/client', 'plugins.client', 'param!'],
  ['DELETE', '/api/plugins/:name', 'plugins.delete', 'param!'],
  ['PATCH', '/api/plugins/:name', 'plugins.patch', 'param!+body'],
  ['GET', '/api/state', 'state.get', undefined, { channel: 'read' }], ['PUT', '/api/state', 'state.put', 'body'],
  ['POST', '/api/share/organize', 'share.organize', 'body', { timeout: 120000, channel: 'model' }],
  ['DELETE', '/api/share/:id', 'share.delete', 'param!'],
  ['GET', '/api/share/groups', 'share.groups', undefined, { channel: 'read' }],
  ['POST', '/api/share/descendant-summary', 'share.descendantSummary', 'body'],
  ['GET', '/api/tasks', 'tasks.get', undefined, { channel: 'read' }], ['PUT', '/api/tasks', 'tasks.put', 'body'],
  ['GET', '/api/tasks/fires', 'tasks.fires', 'query', { channel: 'aux' }],
  ['GET', '/api/update/check', 'update.check', undefined, { timeout: 30000, channel: 'update' }],
  ['GET', '/api/update/status', 'update.status', undefined, { channel: 'aux' }],
  // 大改安装包下载+启动（core 只认 manifest 同步信息；长下载走 update 通道不堵业务）
  ['POST', '/api/update/installer', 'update.installer', 'body', { timeout: 600000, channel: 'update' }],
  ['GET', '/api/perm', 'perm.get', undefined, { channel: 'read' }], ['PUT', '/api/perm', 'perm.put', 'body'],
  ['GET', '/api/files/list', 'files.list', 'query', { channel: 'read' }],
  ['GET', '/api/files/read', 'files.read', 'query', { channel: 'read' }],
  ['POST', '/api/files/write', 'files.write', 'body'],
  ['POST', '/api/files/open', 'files.open', 'body'],
  ['POST', '/api/exec', 'exec.run', 'body', { timeout: 180000, channel: 'exec' }],
  ['POST', '/api/team/create', 'team.create', 'body?', { channel: 'teamRoom' }],
  // 队长改房间码：只限本机（远程 allowlist 不放行，成员改不了码）
  ['POST', '/api/team/change-code', 'team.changeCode', 'body', { channel: 'teamRoom', outdatedWhat: '改房间码' }],
  ['POST', '/api/team/join', 'team.join', 'body', { channel: 'teamRoom' }],
  ['POST', '/api/team/push', 'team.push', 'body', { channel: 'teamRoom' }],
  ['GET', '/api/team/pull', 'team.pull', c => ({ code: c.q.get('code') || '', since: Math.max(0, Math.trunc(+c.q.get('since')) || 0), wait: Math.min(25000, Math.max(0, Math.trunc(+c.q.get('wait')) || 0)), light: c.q.get('light') || undefined, memberId: c.q.get('memberId') || undefined, memberToken: c.q.get('memberToken') || undefined }), { channel: 'teamRoom' }],
  ['POST', '/api/team/sync-from', 'team.syncFrom', 'body', { timeout: 30000, channel: 'teamSend' }],
  ['POST', '/api/team/mirror', 'team.mirror', 'body', { timeout: 45000, channel: 'team' }],
  ['POST', '/api/team/push-remote', 'team.pushRemote', 'body', { timeout: 30000, channel: 'teamSend' }],
  // 好友直邀：收件（LAN 放行）/列表/忽略/直发/探活全走 aux
  // 同一 core 进程，收件箱单例才一致；旧 core 无 op 如实 503
  ['POST', '/api/team/invite', 'team.inviteReceive', 'body', { channel: 'aux', outdatedWhat: '好友直邀' }],
  ['GET', '/api/team/invites', 'team.invites', undefined, { channel: 'aux', outdatedWhat: '好友直邀' }],
  ['POST', '/api/team/invites/dismiss', 'team.inviteDismiss', 'body', { channel: 'aux', outdatedWhat: '好友直邀' }],
  ['POST', '/api/team/invite-send', 'team.inviteSend', 'body', { timeout: 30000, channel: 'teamSend', outdatedWhat: '好友直邀' }],
  ['POST', '/api/team/ping-friend', 'team.pingFriend', 'body', { timeout: 10000, channel: 'teamSend', outdatedWhat: '好友探活' }],
  ['GET', '/api/team/identity', 'team.identity', undefined, { channel: 'aux', outdatedWhat: '好友身份确认' }],
  // 局域网好友自动发现：core 启动后 UDP 广播信标+监听收集
  // peer（真值 memchain-team discover），这里只把昵称参数
  // （?name=，界面设的显示名）、实际监听端口与网卡清单喂
  // core（本机地址/定向广播由 core 算，口径同 lan-address）；
  // aux 通道不排 chat 长 op，旧 core 无此 op 如实 503 不假装
  ['GET', '/api/team/discover', 'team.discover', c => {
    let entries = [];
    try {
      entries = Object.entries(networkInterfaces())
        .flatMap(([name, list]) => (list || []).map(a => ({ name, ...a })));
    } catch { entries = []; }
    return { name: c.q.get('name') || c.q.get('nickname') || undefined,
      port, entries };
  }, { channel: 'aux', outdatedWhat: '局域网好友发现' }],
  // Skill / MCP / 更新渠道读（渠道写在特殊路由：切换后补跑一轮）
  // skills.detect 的 dirs 拆分、home 环境兜底，mcp.discover
  // 的 home、mcp.test 的 clientVersion（ctx codeVersion）
  // 都在 core，sidecar 只透传 query/body
  ['GET', '/api/skills/detect', 'skills.detect', 'query',
    { timeout: 120000, channel: 'long' }],
  ['POST', '/api/skills/import', 'skills.import', 'body', { channel: 'long' }],
  ['GET', '/api/mcp/servers', 'mcp.servers.get', undefined, { channel: 'read' }],
  ['GET', '/api/mcp/discover', 'mcp.discover', undefined, { timeout: 120000, channel: 'long' }],
  ['PUT', '/api/mcp/servers', 'mcp.servers.put', 'body'],
  ['POST', '/api/mcp/test', 'mcp.test', 'body', { timeout: 60000, channel: 'long' }],
  // 对话 MCP/Skill 作用域后端真值：前端 setScope 整表同步，
  // core 按父链只缩不扩收窄落库，chat 时强制执行（工具环
  // 只暴露作用域内 MCP 工具）；旧 core 无 op 如实 503
  ['POST', '/api/scope', 'scope.set', 'body', { outdatedWhat: '作用域后端强制' }],
  ['GET', '/api/scope', 'scope.get', undefined, { channel: 'read', outdatedWhat: '作用域后端强制' }],
  ['GET', '/api/update/channel', 'update.channel.get', undefined, { channel: 'read' }],
].map(([method, pattern, op, payload, opts]) => {
  const names = [];
  const re = new RegExp('^' + pattern.split('/').map(seg => seg.startsWith(':')
    ? (names.push(seg.slice(1)), '([^/]+)')
    : seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('/') + '$');
  return { method, op, payload, opts, re, names };
});
// 多智能体在途去重：同一 slots+task+mode+durationMin 还在跑时
// 重复提交（双击/重试）直接 409，不排队再跑一遍烧调用费；
// 跑完后同任务可正常再跑，不同任务不受影响。准入控制必须在
// sidecar：core 主通道串行排队，迁进 core 时第二请求被看到
// 已是第一跑完之后，去重失效。
const multiInflight = new Map(); // fingerprint -> token
function multiFingerprint(body) {
  const b = body && typeof body === 'object' ? body : {};
  return JSON.stringify({
    // 带 sessionId：同对话双击去重，不同对话同任务可并行
    sessionId: String(b.sessionId || ''),
    slots: Array.isArray(b.slots) ? b.slots.map(x => String(x).trim()) : [],
    task: String(b.task || '').trim(),
    mode: String(b.mode || 'auto'),
    durationMin: b.durationMin ?? 30,
  });
}
// 团队长轮询 waiter：pull?wait=ms 在 sidecar 挂起（不占 core
// 串行通道），房间 join/push 成功即唤醒全部 waiter 立刻回增量，
// 毫秒级到达；超时回空增量由客户端立刻再挂。waiter 只在本
// 进程内存，队长机重启后客户端带 seq 游标重拉补齐。
const teamWaiters = new Map(); // code -> Set<resolve>
// 房间事件代次：push/join 唤醒时递增。长轮询在 core pull
// 前记下代次，pull 返回无事件但代次已变 = pull 期间有
// 新事件且 notify 时 waiter 还没挂上（丢唤醒），必须
// 立刻重拉而不是睡满 wait——旧版只靠 waiter 集合，
// 事件恰落在 pull 与 waitTeam 之间就等满 20 秒。
const teamGen = new Map(); // code -> number
// 事件直回缓存：push/join 成功时 sidecar 已知事件内容与 seq，
// 长轮询被唤醒后直接回缓存增量，省掉第二次 core pull
// （core pull 要恢复全部房间快照+查库，是 60ms 延迟大头）。
// 缓存只作加速：since 早于缓存窗口或缓存缺失时回落 core 真值。
const teamEventCache = new Map(); // code -> {code, seq, members, events[], eventBytes[], bytes}（banned 恒空兼容旧端）
// 房间码规范形（同 core normalize_room_code：trim+大写，
// 4-12 位字母/数字/连字符首尾非连字符）：缓存/waiter 键
// 统一用规范形，成员凭旧码/小写码长轮询与队长新码推送
// 才能同键唤醒；非法形原样作键（core 会回错码，不入缓存）。
function normalizeTeamCode(code) {
  const c = String(code || '').trim().toUpperCase();
  return /^[A-Z0-9][A-Z0-9-]{2,10}[A-Z0-9]$/.test(c) ? c : String(code || '');
}
// 缓存上限：旧房淘汰（LRU 最多 8 间）+ 单房字节上限。
// 不设限时每建一间房就留一份缓存、快照事件每 20 秒一份
// MB 级 payload 堆到 200 条，sidecar 内存只涨不落。
const TEAM_CACHE_MAX_ROOMS = 8;
const TEAM_CACHE_MAX_BYTES = 8_000_000;
const TEAM_CACHE_MAX_EVENTS = 200;
function teamEventBytes(event) {
  try { return Buffer.byteLength(JSON.stringify(event)); }
  catch { return 1024; }
}
function setTeamCache(code, c) {
  teamEventCache.delete(code);
  teamEventCache.set(code, c);
  while (teamEventCache.size > TEAM_CACHE_MAX_ROOMS) {
    const oldest = teamEventCache.keys().next().value;
    if (oldest === code) break;
    teamEventCache.delete(oldest);
    if (!teamWaiters.has(oldest)) teamGen.delete(oldest);
  }
  return c;
}
function cacheTeamEvent(code, event, members) {
  if (!code || !event || typeof event.seq !== 'number') return;
  let c = teamEventCache.get(code);
  // seq 复用失效（0.4.12）：同 seq 不同事件 / seq 回退 =
  // 房间重建或旧房淘汰后同码新房，旧缓存整表作废，
  // 不能把旧房间事件直回给新房间的长轮询。
  if (c && event.seq <= c.seq) {
    const prev = c.events.find(e => e.seq === event.seq);
    const strip = e => JSON.stringify({ ...e, at: 0 });
    if (prev && strip(prev) === strip(event)) {
      if (Array.isArray(members)) c.members = members;
      setTeamCache(code, c);
      return;
    }
    teamEventCache.delete(code);
    c = undefined;
  }
  if (!c) c = { seq: 0, members: [], banned: [], events: [], eventBytes: [], bytes: 0, pruned: [] };
  if (!Array.isArray(c.banned)) c.banned = [];
  if (!Array.isArray(c.eventBytes)) { c.eventBytes = c.events.map(teamEventBytes); }
  if (typeof c.bytes !== 'number')
    c.bytes = c.eventBytes.reduce((a, b) => a + b, 0);
  if (Array.isArray(members)) c.members = members;
  // 成员表随事件同步（0.4.12）：leave 删发送者、kick
  // 删目标、join 补入；只靠 join/pull 更新时被踢者会
  // 一直留在缓存成员表里直回给长轮询。
  else if (event.type === 'kick' && event.payload?.memberId) {
    // 0.7.1 踢人只移出不拉黑：凭房间码可重进，无解封
    c.members = c.members.filter(m => m !== event.payload.memberId);
    c.banned = [];
  }
  else if (event.type === 'leave' && event.memberId)
    c.members = c.members.filter(m => m !== event.memberId);
  else if (event.type === 'join' && event.memberId
    && !c.members.includes(event.memberId))
    c.members = [...c.members, event.memberId];
  if (event.seq > c.seq) {
    // 被取代的旧快照/profile 立刻剪掉（同 core rooms 与
    // 前端 merge 口径：每人只留最新）：seq 空洞无妨，
    // 增量客户端拿到的是最新一份，旧份只有体积。
    if (event.type === 'snapshot' || event.type === 'member-snapshot'
      || event.type === 'profile') {
      // 解散前每人最新 profile 保留（同 core/前端 merge：
      // 解散期心跳只更新 at、昵称冻结在解散前那份）
      const keepProfileSeqs = new Set();
      if (event.type === 'profile') {
        const latestBefore = new Map();
        for (const e of c.events) {
          if (e.type === 'profile') latestBefore.set(e.memberId, e.seq);
          else if (e.type === 'dissolve') {
            for (const seq of latestBefore.values()) keepProfileSeqs.add(seq);
          }
        }
      }
      for (let i = c.events.length - 1; i >= 0; i--) {
        if (c.events[i].type === event.type
          && c.events[i].memberId === event.memberId
          && !keepProfileSeqs.has(c.events[i].seq)) {
          c.bytes -= c.eventBytes[i] || 0;
          if (!Array.isArray(c.pruned)) c.pruned = [];
          c.pruned.push(c.events[i].seq);
          if (c.pruned.length > 1000) c.pruned = c.pruned.slice(-1000);
          c.events.splice(i, 1);
          c.eventBytes.splice(i, 1);
        }
      }
    }
    const bytes = teamEventBytes(event);
    c.events.push(event);
    c.eventBytes.push(bytes);
    c.bytes += bytes;
    c.seq = event.seq;
    // 条数 + 字节双上限：结构事件（任务/转让/踢人等）
    // 优先保留，先淘汰最旧聊天、再 ready、再镜像/心跳
    // （同 core trim_events；窗口缺口由 cachedTeamPull
    // 检出并回落 core，不冒充完整增量）。
    const droppableRank = (t) => (t === 'chat' || t === 'message' ? 0
      : t === 'ready' ? 1
        : t === 'profile' || t === 'snapshot'
          || t === 'member-snapshot' ? 2 : 3);
    while (c.events.length > TEAM_CACHE_MAX_EVENTS
      || (c.bytes > TEAM_CACHE_MAX_BYTES && c.events.length > 1)) {
      let dropAt = 0;
      let bestRank = Infinity;
      for (let i = 0; i < c.events.length; i++) {
        const rank = droppableRank(c.events[i].type);
        if (rank < bestRank) { bestRank = rank; dropAt = i; if (!rank) break; }
      }
      c.bytes -= c.eventBytes[dropAt] || 0;
      c.events.splice(dropAt, 1);
      c.eventBytes.splice(dropAt, 1);
    }
    // 单条事件本身超字节上限：不留在缓存（seq 已推进，
    // cachedTeamPull 对旧 since 回 null 落 core 真值）。
    if (c.bytes > TEAM_CACHE_MAX_BYTES && c.events.length === 1) {
      c.events = [];
      c.eventBytes = [];
      c.bytes = 0;
    }
  }
  setTeamCache(code, c);
}
function cachedTeamPull(code, since) {
  const c = teamEventCache.get(code);
  if (!c || since > c.seq) return null;
  const events = c.events.filter(e => e.seq > since);
  // 缓存窗口盖不住 since（中间事件被裁）则不冒充完整增量：
  // (since, seq] 内每个 seq 要么在窗口里、要么是被取代
  // 快照/profile 的剪枝空洞（c.pruned 记账），否则回落 core。
  if (since < c.seq) {
    const missing = (c.seq - since) - events.length;
    if (missing > 0) {
      const prunedInRange = Array.isArray(c.pruned)
        ? c.pruned.filter(seq => seq > since && seq <= c.seq).length : 0;
      if (missing > prunedInRange) return null;
    }
  }
  setTeamCache(code, c); // LRU 触摸，活跃房不被旧房挤掉
  return {
    // code 是当前房间码：凭旧码长轮询缓存直回也带新码，
    // 成员据此更新本地记录（同 core pull 响应口径）
    ok: true, code: c.code || code, seq: c.seq, members: c.members,
    captainVersion: c.captainVersion || undefined,
    banned: Array.isArray(c.banned) ? c.banned : [],
    events, truncated: false,
  };
}
function notifyTeam(code) {
  // 代次表同样限容：旧房 code 不无限堆积
  if (!teamGen.has(code) && teamGen.size >= 32) {
    const oldest = teamGen.keys().next().value;
    if (oldest !== code && !teamWaiters.has(oldest)) teamGen.delete(oldest);
  }
  // 代次先递增再唤醒：还没挂上 waiter 的长轮询靠代次
  // 变化发现丢唤醒（见 teamLongPull）
  teamGen.set(code, (teamGen.get(code) || 0) + 1);
  const set = teamWaiters.get(code);
  if (!set) return;
  teamWaiters.delete(code);
  for (const resolve of set) resolve();
}
function waitTeam(code, ms, req) {
  return new Promise(resolve => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const set = teamWaiters.get(code);
      if (set) { set.delete(finish); if (!set.size) teamWaiters.delete(code); }
      resolve();
    };
    const timer = setTimeout(finish, ms);
    if (!teamWaiters.has(code)) teamWaiters.set(code, new Set());
    teamWaiters.get(code).add(finish);
    req.once('close', finish); // 客户端断开即释放，不留挂起
  });
}
// 邀请码猜测限速已迁 Rust core（policy::TeamCodeRateLimiter，
// teamRoom 通道进程内计数）：sidecar 只按 socket 注入
// remoteIp 并覆盖客户端同名字段，错码计数/封禁/429 都在
// core。长轮询缓存直回不经 core，封禁中的本机 pull 若缓存
// 有增量仍直回（远程 pull 不走缓存，口径不变）。
async function teamLongPull(req, res, payload) {
  // 缓存/waiter 键用规范形；payload.code 原样交 core resolve
  // （改名别名期内旧码落到新房，响应 code 带当前码）
  const code = normalizeTeamCode(payload.code);
  const since = Math.max(0, Math.trunc(+payload.since) || 0);
  // 缓存已有增量直接回，不进 core
  const hit0 = payload.teamRemote ? null : cachedTeamPull(code, since);
  if (hit0 && hit0.events.length) { json(res, 200, hit0); return 200; }
  const deadline = Date.now() + payload.wait;
  for (;;) {
    const gen0 = teamGen.get(code) || 0;
    const { status, body } = await coreData('team.pull', payload, { channel: 'teamRoom' });
    const out = status === 200 && body && typeof body.httpStatus === 'number' && body.body
      ? body.body : body;
    const hasEvents = out && Array.isArray(out.events) && out.events.length > 0;
    if (status === 200 && out && typeof out.seq === 'number') {
      let c = teamEventCache.get(code)
        || { seq: 0, members: [], banned: [], events: [] };
      // seq 回退/truncated = 房间重建：旧缓存事件作废，
      // 只记新 seq/成员表，增量回落 core 真值
      if (out.seq < c.seq || out.truncated)
        c = { seq: 0, members: [], banned: [], events: [] };
      c.seq = Math.max(c.seq, out.seq);
      if (typeof out.code === 'string' && out.code) c.code = out.code;
      if (typeof out.captainVersion === 'string' && out.captainVersion)
        c.captainVersion = out.captainVersion;
      if (Array.isArray(out.members)) c.members = out.members;
      c.banned = []; // 旧 core 下发的黑名单不再沿用
      setTeamCache(code, c);
      // 当前码与请求码不同（改名别名）：同一缓存也挂到
      // 新码键下，队长本机按新码长轮询能直回增量
      if (c.code && c.code !== code) setTeamCache(c.code, c);
    }
    const remain = deadline - Date.now();
    // pull 期间代次变了 = 新事件已到但 notify 时 waiter
    // 还没挂上：不睡，立刻走缓存/core 重拉（防丢唤醒）
    if (status === 200 && !hasEvents && remain > 0 && !res.destroyed
      && (teamGen.get(code) || 0) !== gen0) {
      const hit = payload.teamRemote ? null : cachedTeamPull(code, since);
      if (hit && hit.events.length) { json(res, 200, hit); return 200; }
      continue;
    }
    if (status !== 200 || hasEvents || remain <= 0 || res.destroyed) {
      const finalStatus = status === 200 && out !== body ? body.httpStatus : status;
      json(res, finalStatus, out);
      return finalStatus;
    }
    await waitTeam(code, remain, req);
    if (res.destroyed) return 0;
    // 被 push/join 唤醒：缓存直回增量，省第二次 core pull
    const hit = payload.teamRemote ? null : cachedTeamPull(code, since);
    if (hit && hit.events.length) { json(res, 200, hit); return 200; }
    if (Date.now() >= deadline) {
      const empty = payload.teamRemote ? null : cachedTeamPull(code, since);
      if (empty) { json(res, 200, empty); return 200; }
    }
  }
}
// 命中返回 true（响应已回）；payload 构建抛错（坏 JSON/坏编码）原样上抛外层 catch。
async function dispatchRoute(req, res, path, method, url) {
  for (const r of ROUTES) {
    const m = r.method === method ? r.re.exec(path) : null;
    if (!m) continue;
    // param 统一 decodeURIComponent（先于 body 解析）：坏编码
    // （如 %E0%A4%A）明确 400，不把编码串当真 id 查库查不到
    const p = {};
    for (let i = 0; i < r.names.length; i++) {
      try { p[r.names[i]] = decodeURIComponent(m[i + 1]); }
      catch {
        const e = new Error('路径参数编码不对，请刷新界面后重试');
        e.status = 400;
        throw e;
      }
    }
    const spec = r.payload; let payload;
    if (typeof spec === 'function') payload = await spec({ req, url, q: url.searchParams, p });
    else if (spec === 'body') payload = { body: await bodyJson(req) };
    else if (spec === 'body?') payload = { body: await bodyJson(req) };
    else if (spec === 'query') payload = Object.fromEntries(url.searchParams);
    else if (spec === 'param+query')
      payload = { ...Object.fromEntries(url.searchParams), [r.names[0]]: p[r.names[0]] };
    else if (typeof spec === 'string' && spec.startsWith('param')) {
      const key = r.names[0];
      payload = { [key]: p[key] };
      if (spec.endsWith('+body')) payload.body = await bodyJson(req);
    } else payload = {};
    if (r.op === 'team.pull') {
      payload.teamRemote = !isLoopbackRemote(req.socket.remoteAddress);
      payload.remoteIp = req.socket.remoteAddress || '';
      if (payload.wait > 0) { await teamLongPull(req, res, payload); return true; }
      await coreRoute(res, r.op, payload, r.opts);
      return true;
    }
    if (r.op === 'team.inviteReceive') {
      // 来源 IP 真值由 socket 定，覆盖客户端同名字段
      if (isPlainObj(payload.body))
        payload.body.remoteIp = req.socket.remoteAddress || '';
      await coreRoute(res, r.op, payload, r.opts);
      return true;
    }
    if (r.op === 'team.push' || r.op === 'team.join') {
      // teamRemote/remoteIp 真值由来源 IP 定，覆盖客户端同
      // 名字段：远程 push 权限与邀请码限速都在 core 按此把关
      if (isPlainObj(payload.body)) {
        payload.body.remoteIp = req.socket.remoteAddress || '';
        if (r.op === 'team.push')
          payload.body.teamRemote = !isLoopbackRemote(req.socket.remoteAddress);
      }
      const out = await coreRoute(res, r.op, payload, r.opts);
      // persisted=false 不入缓存不唤醒（0.4.12）：事件没
      // 落盘，缓存直回会让队员以为已同步、重启后又消失；
      // 发送方 api 抛错重试，落盘成功再缓存唤醒。
      if (out && out.ok !== false && out.persisted !== false) {
        // 缓存键用 core 回的当前码（改名别名期内凭旧码
        // push/join 落到新房）；请求码不同时一并唤醒挂在
        // 旧码上的长轮询
        const requested = normalizeTeamCode(payload.body?.code);
        const code = normalizeTeamCode(out.code || payload.body?.code);
        // 队长退出删房：清缓存并唤醒，长轮询回落 core
        // 得 team_room_gone，不再直回旧房间事件
        if (r.op === 'team.push' && payload.body?.type === 'leave'
          && payload.body?.memberId === 'captain'
          && !payload.body?.teamRemote) {
          teamEventCache.delete(code);
          if (requested !== code) teamEventCache.delete(requested);
          notifyTeam(code);
          if (requested !== code) notifyTeam(requested);
          return true;
        }
        if (r.op === 'team.push' && typeof out.seq === 'number' && !out.deduped) {
          cacheTeamEvent(code, {
            seq: out.seq, type: payload.body?.type || 'message',
            ...(payload.body?.memberId !== undefined
              ? { memberId: payload.body.memberId } : {}),
            ...(payload.body?.payload !== undefined
              ? { payload: payload.body.payload } : {}),
            at: Date.now(),
          });
        }
        if (r.op === 'team.join' && typeof out.seq === 'number' && !out.reconnected) {
          cacheTeamEvent(code, {
            seq: out.seq, type: 'join',
            memberId: out.memberId || payload.body?.memberId, at: Date.now(),
          }, out.members);
        } else if (r.op === 'team.join' && Array.isArray(out.members)) {
          const c = teamEventCache.get(code);
          if (c) c.members = out.members;
        }
        const cached = teamEventCache.get(code);
        if (cached) cached.code = code;
        notifyTeam(code);
        if (requested !== code) notifyTeam(requested);
      }
      return true;
    }
    if (r.op === 'team.create' || r.op === 'team.changeCode') {
      // 建房前核心健康检查：teamRoom 通道进程没在跑时先真探活一次，
      // core 缺 DLL/熔断在此就人话报错，不进建房流程留半成品房间
      // 状态/缓存。进程已在跑说明刚应答过，不额外往返拖慢建房。
      const roomProc = channels.teamRoom.proc;
      if (!roomProc || roomProc.killed) {
        const probe = await coreData('app.health', {},
          { timeout: 20000, channel: 'teamRoom' });
        if (probe.status !== 200) {
          json(res, probe.status, probe.body);
          return true;
        }
      }
      const out = await coreRoute(res, r.op, payload, r.opts);
      if (out && out.ok !== false && typeof out.code === 'string' && out.code) {
        const code = normalizeTeamCode(out.code);
        if (r.op === 'team.create') {
          // 自定义码可复用旧码：清掉同码旧房缓存，防长
          // 轮询直回已解散旧房事件；唤醒挂旧码的 waiter
          // 回落 core 拿新房真值（reused 回现房同理无害）
          teamEventCache.delete(code);
          notifyTeam(code);
        } else if (!out.deduped && typeof out.seq === 'number') {
          // 改名成功：缓存迁到新码键并入 room-code 事件，
          // 旧码/新码 waiter 一并唤醒（成员凭旧码长轮询
          // 立刻回增量+新码，不等超时）
          const requested = normalizeTeamCode(payload.body?.code);
          const c = teamEventCache.get(requested)
            || teamEventCache.get(code);
          if (c) {
            teamEventCache.delete(requested);
            c.code = code;
            setTeamCache(code, c);
          }
          cacheTeamEvent(code, {
            seq: out.seq, type: 'room-code', memberId: 'captain',
            payload: { code }, at: Date.now(),
          });
          const cached = teamEventCache.get(code);
          if (cached) cached.code = code;
          notifyTeam(code);
          if (requested !== code) notifyTeam(requested);
        }
      }
      return true;
    }
    if (r.op === 'team.mirror') {
      // 长轮询 mirror：超时随 wait 放宽（wait 上限 25s + 往返余量）
      const wait = Math.min(25000, Math.max(0, Math.trunc(+payload.body?.wait) || 0));
      await coreRoute(res, r.op, payload,
        { timeout: wait + 20000, channel: 'team' });
      return true;
    }
    if (r.op === 'multi.send') {
      const fp = multiFingerprint(payload.body);
      if (multiInflight.has(fp)) {
        json(res, 409, { ok: false, reason: 'multi_duplicate',
          hint: '相同的多智能体任务还在运行中，不要重复提交，等它跑完再试' });
        return true;
      }
      const token = {};
      multiInflight.set(fp, token);
      // 用户点停止（客户端断开）后同任务重发必须能真重跑：
      // 断开即释放指纹（旧轮在 core 里跑完为止，结果无人
      // 接收；token 比对防旧轮 finally 误删新轮指纹）。
      res.once('close', () => {
        if (!res.writableEnded && multiInflight.get(fp) === token)
          multiInflight.delete(fp);
      });
      // 商讨超时随设定时长放宽（默认 30 分钟 + 5 分钟裁决余量），
      // 不被固定 5 分钟掐掉长商讨
      const mins = Math.min(120, Math.max(1, Math.trunc(+payload.body?.durationMin) || 30));
      try {
        await coreRoute(res, r.op, payload,
          { ...r.opts, timeout: mins * 60000 + 300000, queueTimeoutMs: 60000 });
      }
      finally {
        if (multiInflight.get(fp) === token) multiInflight.delete(fp);
      }
      return true;
    }
    await coreRoute(res, r.op, payload, r.opts);
    return true;
  }
  return false;
}

// ---------- HTTP ----------
// maxHeaderSize 放宽：记忆检索 GET 带中文查询时 URL 编码膨胀，默认 16KB
// 在约 2000 汉字查询时直接 431（实测），本地服务放宽到 64KB
const server = createServer({ maxHeaderSize: 65536 }, async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const path = url.pathname;
  const method = req.method;
  try {
    // 局域网门禁（监听 0.0.0.0 的前提，见 [lan] 段）：非本机
    // 请求只放行团队 join/pull/push/invite，其余接口与静态界面只限本机
    if (!isLoopbackRemote(req.socket.remoteAddress)
        && !isLanAllowedRequest(method, path))
      return json(res, 403, { ok: false, reason: 'lan_forbidden',
        hint: '局域网只开放团队加入与同步（凭邀请码），其余功能只能在队长机本机使用' });
    // DNS rebinding 防护：本机接口 Host 必须是本机名（局域网 team 除外）
    if (path.startsWith('/api/') && !isLanAllowedRequest(method, path)) {
      const host = String(req.headers.host||'').replace(/:\d+$/,'').replace(/^\[|\]$/g,'');
      if (!['127.0.0.1','localhost','::1'].includes(host))
        return json(res, 403, { ok:false, hint:'请求来源不允许' });
    }
    // 防跨站请求：写操作必须带同源界面加的自定义头；跨站 Origin 直接拒
    if (path.startsWith('/api/') && method !== 'GET') {
      const origin = req.headers.origin;
      if (origin) { try { if (new URL(origin).host !== req.headers.host)
        return json(res, 403, { ok: false, hint: '跨站请求已拒绝' }); } catch {
        return json(res, 403, { ok: false, hint: '跨站请求已拒绝' }); } }
      if (req.headers['x-memchain-client'] !== '1')
        return json(res, 403, { ok: false, hint: '请求缺少忆链客户端标记，已拒绝（请从忆链界面操作）' });
    }
    // health 只认 GET：其他方法不命中任何路由，落底部 404
    // （与既有方法不匹配口径一致），不拿写方法探活/触发 core
    if (path === '/api/health' && method === 'GET') {
      return json(res, 200, await healthBodyFast());
    }

    // 队长机局域网地址：网卡枚举只有 sidecar 进程看得见，拍平
    // 喂 core op team.lanAddress 分类排序组装响应（url 带实际
    // 监听端口）；枚举抛错按空清单喂，core 回 ipconfig 指引。
    if (path === '/api/team/lan-address' && method === 'GET') {
      let entries = [];
      try {
        entries = Object.entries(networkInterfaces())
          .flatMap(([name, list]) => (list || []).map(a => ({ name, ...a })));
      } catch { entries = []; }
      const listenPort = server.address()?.port ?? port;
      const { status, body } = await coreData('team.lanAddress',
        { entries, port: listenPort },
        { timeout: 10000, channel: 'aux', outdatedWhat: '局域网队长地址' });
      if (status === 200) return json(res, 200, body.body ?? body);
      // 旧 core 没有此 op（热更新换不了 core）：本地最小兜底只筛
      // RFC1918 私有 IPv4 去重列出，不排序不标虚拟网卡，功能不断；
      // 装新版安装包后恢复 Rust 分类排序。
      const seen = new Set(); const addresses = [];
      for (const e of entries) {
        const o = parseIpv4(e.address);
        if (!o || e.internal || (e.family !== 'IPv4' && e.family !== 4)) continue;
        const priv = o[0] === 10 || (o[0] === 172 && o[1] >= 16 && o[1] <= 31)
          || (o[0] === 192 && o[1] === 168);
        if (!priv || seen.has(e.address)) continue;
        seen.add(e.address);
        addresses.push({ name: e.name, address: e.address,
          url: `http://${e.address}:${listenPort}`, virtual: false });
      }
      return json(res, 200, { ok: true, port: listenPort,
        urls: addresses.map(a => a.url), addresses,
        hint: addresses.length
          ? '核心组件较旧，地址未按物理/虚拟网卡排序：优先选 WLAN/以太网那个；装最新版安装包后自动排序。'
          : '没找到局域网地址：确认队长机已连 WiFi/网线，或在队长机运行 ipconfig 看 IPv4 地址手动填写。' });
    }

    // 好友系统 sidecar 自理（不经 core）：core 启动恢复期
    // 申请/私信收件也不丢，排在 startupDone 门禁之前
    if (await friendRoute(req, res, path, method, url)) return;
    // 队长分配模型中转 sidecar 自理（同好友口径，不经 core
    // 路由表；中转调用内部再调 core chat.send 用队长密钥）
    if (await relayRoute(req, res, path, method, url)) return;

    if (!startupDone && path.startsWith('/api/'))
      return json(res, 503, { ok: false, reason: 'starting',
        hint: '忆链正在启动恢复，请稍候几秒再试' });
    if (path === '/api/multi/downgrade-decide' && method === 'POST') {
      const db = await bodyJson(req);
      const resolveChoice = pendingDowngrade.get(String(db.id || ''));
      const choice = ['continue-all-in', 'reduce-lanes', 'pivot', 'stop']
        .includes(db.choice) ? db.choice : '';
      if (!resolveChoice || !choice)
        return json(res, 404, { ok: false,
          hint: '这个降级提议已超时或不存在，已默认继续' });
      resolveChoice(choice);
      return json(res, 200, { ok: true, choice });
    }
    if (path === '/api/multi' && method === 'POST') {
      let mb = await bodyJson(req); // 续跑轮重赋值，const 会崩 Assignment to constant variable
      // 会话上下文信号（0.7.4 路B）：续聊「继续」本身无解题
      // 信号，前端按 session 附件/解题历史带 solvingContext；
      // sidecar 归一后随 body 进 core/super，并据此把商讨
      // 纠正为执行（与 core D1 同口径），mode 来源全程留痕。
      const requestedMode = ['auto', 'execute', 'discuss'].includes(mb.mode)
        ? mb.mode : 'auto';
      const solvingContext = mb.solvingContext === true
        || mb.solvingContext?.active === true;
      const solvingReasons = (Array.isArray(mb.solvingContextReasons)
        ? mb.solvingContextReasons
        : Array.isArray(mb.solvingContext?.reasons)
          ? mb.solvingContext.reasons : [])
        .map(x => String(x).slice(0, 60)).filter(Boolean).slice(0, 6);
      mb.requestedMode = requestedMode;
      mb.solvingContext = solvingContext;
      mb.solvingContextReasons = solvingReasons;
      if (solvingContext && requestedMode !== 'execute') {
        mb.mode = 'execute';
        mb.modeSource = 'solvingContext';
      } else {
        mb.mode = requestedMode;
        mb.modeSource = 'request';
      }
      const modeTraceText = `mode来源：请求mode=${requestedMode}`
        + ` 最终mode=${mb.mode} 来源=${mb.modeSource}`
        + ` solvingContext=${solvingContext}`
        + (solvingReasons.length ? `（${solvingReasons.join('、')}）` : '')
        + ` ${kernelLabel()}`;
      // 在途去重必须在本 SSE 路由做：0.4.98 起 /api/multi
      // 先于 dispatchRoute 命中，dispatch 里的指纹去重与
      // 动态超时成了死代码，双击同任务真跑两遍。
      const fp = multiFingerprint(mb);
      if (multiInflight.has(fp)) {
        return json(res, 409, { ok: false, reason: 'multi_duplicate',
          hint: '相同的多智能体任务还在运行中，不要重复提交，等它跑完再试' });
      }
      const fpToken = {};
      multiInflight.set(fp, fpToken);
      const releaseFp = () => {
        if (multiInflight.get(fp) === fpToken) multiInflight.delete(fp);
      };
      // 停止（客户端断开）即释放指纹，同任务重发真重跑
      res.once('close', () => { if (!res.writableEnded) releaseFp(); });
      trackResponseGeneration(res);
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive' });
      const clientCtl = new AbortController();
      res.once('close', () => { if (!res.writableEnded) clientCtl.abort(); });
      const sse = o => { if (!res.writableEnded && !res.destroyed) res.write('data: ' + JSON.stringify(o) + '\n\n'); };
      sse({ memchain_event: { event: 'progress', kind: 'multi-start',
        kernelName: KERNEL_NAME, kernelVersion: kernelVersionOf(),
        coreVersion: lastHealthBody?.coreVersion || null,
        text: `多智能体已启动，各路并行执行中（${kernelLabel()}）` } });
      // mode 来源进 trace（前端原样入轨迹、诊断可解析）
      sse({ memchain_event: { event: 'progress', kind: 'mode',
        text: modeTraceText, requestedMode, finalMode: mb.mode,
        modeSource: mb.modeSource, solvingContext,
        solvingContextReasons: solvingReasons,
        kernelName: KERNEL_NAME, kernelVersion: kernelVersionOf(),
        coreVersion: lastHealthBody?.coreVersion || null } });
      // 原始帧去重（0.7.4）：剪枝/汇总模板同文只转发一次，
      // 重复只计数、终局合并报 ×N（叙述层照常吃全量计数）
      const rawDeduper = createEventDeduper();
      // lane 累计计量：终局 usage 以 lane 为准（无 usage 时
      // 用 lane-rate aggTokens，诊断不再 token=0）
      let laneAggTokens = 0;
      const laneTokens = new Map();
      // 本地 continuation token 跟踪：片段事件带最新 token，
      // 自动续跑轮原样带回（core/super 同口径裁决不回退）
      let lastContinuationToken = mb.continuationToken || '';
      const forwardRaw = (ev) => {
        if (ev?.continuationToken)
          lastContinuationToken = String(ev.continuationToken);
        if (ev?.kind === 'lane-rate') {
          laneAggTokens = Math.max(laneAggTokens,
            Number(ev.aggTokens) || 0);
          if (ev.agent) laneTokens.set(String(ev.agent),
            Math.max(laneTokens.get(String(ev.agent)) || 0,
              Number(ev.tokens) || 0));
        }
        if (!rawDeduper.check(ev)) sse({ memchain_event: ev });
      };
      const flushDedupeSummary = () => {
        const text = rawDeduper.summaryText();
        if (text) sse({ memchain_event: { event: 'progress',
          kind: 'dedupe', text, repeatCounts: rawDeduper.counts() } });
      };
      // 过程播报同源：所有进度/工具/黑板帧先过本地叙述引擎，
      // 播报帧与原始帧同流发出；对话进度流与控制台读同一播报源
      const narrator = createNarrator({
        lanes: (Array.isArray(mb.slots) ? mb.slots : [])
          .map((slot, i) => `路${i + 1} ${superLaneLabel(String(slot))}`),
      });
      const narrate = (ev) => {
        const frame = narrator.push(ev);
        if (frame) sse({ memchain_event: frame });
      };
      narrate({ event: 'progress', kind: 'multi-start', text: '多智能体已启动' });
      try {
        let out;
        // 未突破永不终局：停止只认三条件——用户断流、
        // 真验证达成、用户设定 token 预算累计耗尽（跨
        // 续跑轮累计扣减，不每轮重置预算）。恢复阶梯
        // 轮换换表征/工具/分解/对立路/清账隔离；阶段
        // 报告只带最新一份，不堆进任务污染上下文。
        const LADDER = [
          '换表征：换数据表示/编码/视角重述找新异常，最小探针',
          '换工具/入口：禁用当前组合，换专用工具/数据源，先探活校验通路',
          '换分解：拆可独立验证子目标逐个对证，卡哪步攻哪步',
          '对立路：假设主假设对立面成立，专找反证探针与主路对账',
          '假设账本清账+旧文档隔离：未验假设逐条证伪回写，旧 WP/交付只作候选'];
        // 缺省预算与 core/super 同口径 150 万；显式 0=不限
        let budgetLeft = mb.tokenBudget === 0 ? 0
          : (Number(mb.tokenBudget) || 1500000);
        for (let contRound = 0; ; contRound++) {
        if (Array.isArray(mb.slots) && mb.slots.some(x => String(x).startsWith('team-super / '))) {
          out = await superMultiCompute(mb, ev => { forwardRaw(ev); narrate(ev); }, clientCtl.signal);
        } else {
          const mins = Math.min(120, Math.max(1, Math.trunc(+mb.durationMin) || 30));
          const r = await callCore({ body: mb, op: 'multi.send', dbPath, credPath, dataDir, appRoot, workspace: workspaceRoot, codeVersion: VERSION, nodePath: process.execPath }, mins * 60000 + 300000,
            ev => { if (ev.event === 'progress' || ev.event === 'tool') { forwardRaw(ev); narrate(ev); } }, pickMultiChannel(), { idleMs: 1800000, queueTimeoutMs: 60000, signal: clientCtl.signal });
          out = r && r.body ? r.body : r;
          if (!r.ok || (out && out.ok === false)) throw new Error(scrubVerbatimText((out && out.hint) || r.hint || r.error || '多智能体调用失败'));
        }
        const finalText = String(out?.final || out?.finalText || '');
        const verifiedDone = /已验证拿到|目标已由|验证通过|校验通过/.test(finalText)
          && !/未验证|未突破/.test(finalText);
        const unbroken = /未突破|未取得|未拿到|还没解出|未能解出|解不出来|当前不行|预算熔断|not solved/i.test(finalText);
        if (budgetLeft > 0) {
          // 预算含输入+输出（权重审计 P0：只算输出虚低）
          const used = Number(out?.usage?.total
            ?? out?.usage?.total_tokens)
            || (Number(out?.usage?.prompt ?? out?.usage?.prompt_tokens) || 0)
              + (Number(out?.usage?.reply
                ?? out?.usage?.completion_tokens) || 0)
            || Math.ceil(finalText.length / 2); // 无 usage 按产出估，防预算永不扣
          budgetLeft -= used;
        }
        if (/工具预算缺口/.test(finalText)) {
          sse({ memchain_event: { event: 'progress', kind: 'tool-budget-gap',
            kernelName: KERNEL_NAME, kernelVersion: kernelVersionOf(),
            coreVersion: lastHealthBody?.coreVersion || null,
            text: `单任务工具调用总量已触顶（软上限 240，${kernelLabel()}），明示缺口停续跑、不假终局；用户发继续可再跑新一轮` } });
          break;
        }
        if (!unbroken || verifiedDone || clientCtl.signal.aborted
            || !(solvingContext || mb.mode === 'execute')) break;
        if (mb.tokenBudget !== 0 && budgetLeft <= 0) {
          sse({ memchain_event: { event: 'progress', kind: 'budget-stop',
            text: '未突破但用户设定 token 预算已累计耗尽，停止续跑（停止三条件之一）；调大预算或发继续可再跑' } });
          break;
        }
        const step = LADDER[contRound % LADDER.length];
        sse({ memchain_event: { event: 'progress', kind: 'auto-continue',
          text: `汇总未突破不终局，自动续跑第 ${contRound + 1} 轮：${step}` } });
        // 续跑走片段恢复（0.7.21）：只传短续聊句+阶梯 Hint
        // +本地 continuation token，不拼 baseTask+阶段报告
        // 整轮重开（片段/已试账本/本地 token 预算不清零；
        // 组队路片段在 sidecar 本地文件，core 路在 Rust kv）
        if (!mb.sessionId) {
          sse({ memchain_event: { event: 'progress', kind: 'auto-continue-blocked',
            text: '未突破不终局，但本轮无会话片段可恢复，不整轮重开重复清点；发「继续」走片段恢复续跑' } });
          break;
        }
        mb = { ...mb,
          ...(lastContinuationToken
            ? { continuationToken: lastContinuationToken } : {}),
          ...(mb.tokenBudget !== 0
            ? { tokenBudget: budgetLeft } : {}),
          hints: [...(Array.isArray(mb.hints) ? mb.hints : []),
            `自动续跑第 ${contRound + 1} 轮恢复阶梯：${step}；旧 WP/交付只作候选隔离，须真验证才达成`],
          task: '继续' };
        }
        narrate({ event: 'progress', kind: 'multi-done', text: '各路完成，主智能体已汇总' });
        flushDedupeSummary();
        // 终局标注 mode 来源/coreVersion + usage 以 lane 对齐
        if (out && typeof out === 'object') {
          out.requestedMode = out.requestedMode || requestedMode;
          out.finalMode = out.finalMode || mb.mode;
          out.modeSource = out.modeSource || mb.modeSource;
          out.solvingContext = solvingContext;
          out.coreVersion = out.coreVersion
            || lastHealthBody?.coreVersion || null;
          out.kernelName = out.kernelName || KERNEL_NAME;
          out.kernelVersion = out.kernelVersion || out.coreVersion || null;
          out.codeVersion = VERSION;
          out.coreMismatch = out.coreVersion !== VERSION;
          if (out.coreMismatch) sse({ memchain_event: {
            event: 'progress', kind: 'core-mismatch',
            text: `${KERNEL_NAME} 与代码不同版（coreVersion=${out.coreVersion || '未知'} 代码=${VERSION}），本轮机制以旧 core 为准，装同版安装包后才可证新机制生效` } });
          const laneTotal = Math.max(laneAggTokens,
            [...laneTokens.values()].reduce((a, n) => a + n, 0));
          const u = out.usage && typeof out.usage === 'object'
            ? out.usage : null;
          const replyU = Number(u?.reply ?? u?.completion_tokens) || 0;
          if (laneTotal > replyU) {
            out.usage = { prompt: Number(u?.prompt) || 0,
              reply: laneTotal,
              total: Math.max(Number(u?.total) || 0,
                (Number(u?.prompt) || 0) + laneTotal),
              estimated: u?.estimated !== false,
              aggTokens: laneTotal };
          } else if (u && !u.aggTokens) {
            out.usage = { ...u, aggTokens: laneTotal };
          }
        }
        sse({ multi_result: out });
      } catch (e) {
        flushDedupeSummary();
        if (!clientCtl.signal.aborted) sse({ error: { message: scrubVerbatimText(e.message) } });
      } finally { releaseFp(); }
      if (!res.writableEnded && !res.destroyed) { res.write('data: [DONE]\n\n'); return res.end(); }
      return;
    }
    // 识图层（本机接口，LAN 门禁已拦非本机）：无视觉模型时
    // 只有图像画像（RapidOCR runner/权重未落地、Florence
    // 可选下载未默认装；引擎未就绪如实标 unavailable）
    // 出结构化证据；不接触模型密钥、不出本机。
    if (path === '/api/vision/analyze' && method === 'POST') {
      const b = await bodyJson(req, 48e6);
      const raw = typeof b.dataUrl === 'string' ? b.dataUrl
        : typeof b.base64 === 'string' ? b.base64 : '';
      const b64 = raw.includes(',') ? raw.slice(raw.indexOf(',') + 1) : raw;
      if (!b64) return json(res, 400, { ok: false, hint: '没有收到图片数据' });
      const bytes = Buffer.from(b64, 'base64');
      if (!bytes.length || bytes.length > 32 * 1024 * 1024)
        return json(res, 400, { ok: false, hint: '图片为空或超过 32MB，先压缩再发' });
      const need = ['text', 'scene', 'auto'].includes(b.need) ? b.need : 'auto';
      const ocr = rapidOcrAdapter();
      const scene = florenceAdapter();
      const ev = await analyzeVision(bytes, {
        // 无本地引擎时如实标 profile-only，不宣称本地识图
        need, route: (ocr || scene) ? 'local-default' : 'profile-only',
        ocr, scene,
      });
      return json(res, 200, { ok: true, evidence: ev,
        render: renderVisionForModel(ev), boardLines: visionBoardLines(ev) });
    }
    if (await dispatchRoute(req, res, path, method, url)) return;

    // --- 模型对话（流式 SSE 转发） ---
    if (path === '/api/chat' && method === 'POST') {
      trackResponseGeneration(res);
      const b = await bodyJson(req);
      // 队长分配模型：slot「team-relay / 模型名」经队长机
      // 中转（密钥不出队长机），不走本机 core
      if (typeof b.slot === 'string' && (b.slot.startsWith('team-relay / ')
        || b.slot.startsWith('team-super / ')))
        return relayMemberChat(req, res, b);
      stripReserved(b); // chat 直转发不经 coreData，保留键同样先剥
      normalizeCorePayload('chat.send', { body: b }); // path/cwd/workPath 剥 verbatim 前缀
      if (!coreBin()) return json(res, 503, { ok: false, reason: 'core_outdated',
        hint: 'Rust 核心组件版本太旧或未就绪，不支持模型对话：请安装最新版忆链安装包后重试（热更新换不了核心组件，本版需重装一次）' });
      let headersSent = false;
      let streamFailed = false;
      const clientCtl = new AbortController();
      res.once('close', () => { if (!res.writableEnded) clientCtl.abort(); });
      const ensureSse = () => {
        if (headersSent || res.writableEnded || res.destroyed) return;
        headersSent = true;
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store', connection: 'keep-alive' });
      };
      const sse = obj => { ensureSse();
        if (!res.writableEnded && !res.destroyed) res.write('data: ' + JSON.stringify(obj) + '\n\n'); };
      // 单路过程播报：与多路同一叙述引擎（主路一栏），工具/进度
      // 帧生成人话阶段播报，对话与控制台同源回看
      const chatNarrator = createNarrator({ lanes: ['主路'] });
      const narrateChat = (ev) => {
        const frame = chatNarrator.push(ev);
        if (frame) sse({ memchain_event: frame });
      };
      try {
        const r = await callCore({ body: b, op: 'chat.send', dbPath, credPath, dataDir, appRoot,
          workspace: workspaceRoot, codeVersion: VERSION, nodePath: process.execPath,
          ...(process.env.MEMCHAIN_SHELL_VERSION
            ? { shellVersion: process.env.MEMCHAIN_SHELL_VERSION } : {}) },
          600000, ev => { if (ev.event === 'delta' && (ev.content || ev.reasoningContent))
            sse({ choices: [{ delta: { content: ev.content || '',
              ...(ev.reasoningContent ? { reasoning_content: ev.reasoningContent } : {}) } }] });
            // token usage 真值透传（0.4.60）：core 末帧 usage 事件转
            // OpenAI 形 usage 帧，前端定格真值；旧 core 不发则前端估算标注
            if (ev.event === 'usage' && ev.usage)
              sse({ choices: [], usage: ev.usage });
            // 0.4.98 思索进度/工具事件透传，前端实时流程面板
            if (ev.event === 'progress' || ev.event === 'tool') {
              sse({ memchain_event: ev }); narrateChat(ev);
            } },
          // 生成中其他对话可发：chat 按会话哈希分 4 条 core
          // 通道并行（同会话保序、异会话不排队），不再全挤
          // main 单通道串行；无会话 id 时走 chat 池挑最闲。
          b.sessionId ? laneChannel(`chat${[...String(b.sessionId)]
            .reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7) % 4}`)
            : pickChatChannel(),
          { idleMs: 1800000, queueTimeoutMs: 120000, signal: clientCtl.signal });
        const out = r && r.body ? r.body : r;
        if (!r.ok || (out && out.ok === false)) {
          const hint = scrubVerbatimText((out && out.hint) || r.hint || r.error || '模型调用失败');
          if (!headersSent && out && out.phase === 'pre')
            return json(res, r.httpStatus || r.status || 400,
              { ok: false, hint, ...(out.reason ? { reason: out.reason } : {}) });
          if (!headersSent && /未知 op/.test(r.error || ''))
            return json(res, 503, { ok: false, reason: 'core_outdated',
              hint: 'Rust 核心版本太旧，不支持模型对话：请安装最新版忆链安装包（热更新换不了核心组件）' });
          streamFailed = true;
          // 带上游真实状态码：前端容灾据此决定切不切备用模型
          sse({ error: { message: hint },
            ...(typeof out?.status === 'number' ? { status: out.status } : {}) });
        }
      } catch (e) {
        if (clientCtl.signal.aborted) return;
        if (!headersSent)
          return json(res, 502, { ok: false, reason: 'core_error',
            hint: scrubVerbatimText('Rust 核心响应异常：' + e.message) });
        streamFailed = true;
        sse({ error: { message: scrubVerbatimText(e.message) } });
      }
      if (clientCtl.signal.aborted) return;
      ensureSse();
      // 出错后不再补 [DONE]：[DONE] 是正常终局标记，补了会让
      // 只看终局的客户端把失败当完整回复。错误事件已如实发出，
      // 前端须以 error 事件为准抛错（见报告契约）。
      if (!streamFailed) res.write('data: [DONE]\n\n');
      return res.end();
    }
    // --- 特殊：热更新落地/回滚/channel 写（并发门、重启、切换后补跑） ---
    if (path === '/api/update/apply' && method === 'POST') {
      const out = await manualUpdateRoute(res, 'update.applyRoute',
        { body: await bodyJson(req) },
        { timeout: 480000, channel: 'update', outdatedWhat: '热更新落地' });
      if (out && out.needRestart) restartSelf();
      return;
    }
    if (path === '/api/update/rollback' && method === 'POST') {
      const out = await manualUpdateRoute(res, 'update.rollbackRoute',
        { body: await bodyJson(req) },
        { timeout: 180000, channel: 'update', outdatedWhat: '更新回滚' });
      if (out && out.needRestart) restartSelf();
      return;
    }
    if (path === '/api/update/channel' && method === 'PUT') {
      // 走 update 通道：清退避的静态量在 tick 所在 core 进程，
      // 走 main 通道清的是另一个进程、poll 退避根本没清
      const out = await coreRoute(res, 'update.channel.put',
        { body: await bodyJson(req) }, { channel: 'update' });
      if (out && out.ok) scheduleUpdateTick(0); // 切换后立刻按新通道节奏跑
      return;
    }
    // --- 静态前端：React 构建产物 frontend-dist 为默认界面 ---
    if (path === '/react' || path === '/react/' || path.startsWith('/react/')) {
      const target = path.startsWith('/react/assets/') ? path.slice('/react'.length) : '/';
      res.writeHead(302, { location: target, 'cache-control': 'no-store' });
      return res.end();
    }
    if (path === '/' || path === '/index.html') return await serveDist(res, 'index.html');
    if (method === 'GET' && !path.startsWith('/api/'))
      return await serveDist(res, path.replace(/^\/+/, ''));
    return json(res, 404, { ok: false, hint: '接口不存在：' + path });
  } catch (e) {
    return json(res, e.status || 500, { ok: false, hint: scrubVerbatimText(e.message),
      ...(e.reason ? { reason: e.reason } : {}) });
  }
});

// --- 静态文件服务（防穿越、正确 MIME、dist 缺失人话 503 不白屏） ---
const DIST_MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.ico': 'image/x-icon', '.webp': 'image/webp',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8', '.webmanifest': 'application/manifest+json' };
function distMissing(res) {
  res.writeHead(503, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  return res.end('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'
    + '<title>忆链 MemChain</title></head><body style="font-family:system-ui,sans-serif;'
    + 'padding:48px;line-height:1.8;color:#111"><h1>界面文件还没就绪</h1>'
    + '<p>React 界面构建产物（frontend-dist）缺失，本地服务本身是好的，数据没有丢。</p>'
    + '<p>请安装最新版忆链安装包，或等热更新把界面文件补齐后刷新这一页。</p>'
    + '<p><a href="/">刷新重试</a></p></body></html>');
}
async function serveDist(res, rel) {
  let decoded;
  try { decoded = decodeURIComponent(rel); } catch { return json(res, 400, { ok: false, hint: '路径不允许' }); }
  if (!decoded || decoded.includes('\\') || decoded.includes('\0') ||
      decoded.split('/').some(p => p === '..' || p === '.'))
    return json(res, 403, { ok: false, hint: '路径不允许' });
  const fp = resolve(frontendDistRoot, decoded);
  const inside = relative(frontendDistRoot, fp);
  if (!inside || inside.startsWith('..') || isAbsolute(inside))
    return json(res, 403, { ok: false, hint: '路径不允许' });
  let buf;
  try { buf = await readFile(fp); }
  catch {
    if (decoded === 'index.html') return distMissing(res);
    return json(res, 404, { ok: false, hint: '界面文件不存在：' + decoded + '（可能热更新还没补齐，刷新或稍后再试）' });
  }
  const dot = decoded.lastIndexOf('.');
  const ct = DIST_MIME[dot >= 0 ? decoded.slice(dot).toLowerCase() : ''] || 'application/octet-stream';
  const hashed = /-[A-Za-z0-9_-]{8,}\.(js|css)$/.test(decoded);
  const cache = decoded.endsWith('.html') ? 'no-store' : hashed ? 'public, max-age=31536000, immutable' : 'no-cache';
  res.writeHead(200, { 'content-type': ct, 'cache-control': cache });
  return res.end(buf);
}

// ---------- 启动：先监听再 journal 恢复 ----------
// 旧版同步等 app.startup（最长 120s）才 listen，壳只等 25s
// 就杀树重试，恢复慢时永远起不来。先 listen：health 回
// starting、其余 /api 503，壳/界面等恢复完成再用真接口。
let journalRolledBackSidecar = false;
let updateDisabled = process.env.MEMCHAIN_DISABLE_UPDATE === '1';
let pollBaseMs = 10000;
server.on('error', e => {
  if (e.code === 'EADDRINUSE') console.error(`端口 ${port} 已被占用：可能有旧的忆链进程残留，请关掉旧窗口/结束旧进程后重试。`);
  else console.error('本地服务监听失败：', e.message);
  killAllCores();
  process.exit(4);
});
// 监听 0.0.0.0：团队成员要从局域网连队长机的 join/pull/push（只绑
// 127.0.0.1 时队长地址发出去也连不上）；非本机请求在 handler
// 入口被门禁只放行那两条，其余接口仍只限本机（见 [lan] 段）。
// keep-alive 15s：成员长轮询/发送复用连接省建连；过长会让
// 只读 EOF 的客户端（SSE 后）干等，15s 足够覆盖轮询间隔
server.keepAliveTimeout = 15_000;
server.headersTimeout = 20_000;
server.on('connection', (socket) => { socket.setNoDelay(true); });
server.listen(port, '0.0.0.0', () => {
  console.log(`memchain sidecar http://127.0.0.1:${port} data=${dataDir}`);
});
(async () => {
  if (coreBin()) {
    const { status, body } = await coreData('app.startup', {}, { timeout: 120000, channel: 'update' });
    const out = status === 200 && body.body ? body.body : null;
    if (out) {
      for (const line of out.logs || []) console.error(line);
      journalRolledBackSidecar = !!out.rolledBackSidecar;
      updateDisabled = !!out.updateDisabled;
      if (out.pollBaseMs > 0) pollBaseMs = out.pollBaseMs;
    } else {
      console.error('启动恢复未完成（core 太旧或异常，journal 保留，下次启动重试）：', body.hint || status);
    }
  }
  startupDone = true;
  // journal 回滚了 sidecar 文件但本进程跑的还是替换后的代码：重启一次让旧版代码真正生效
  if (journalRolledBackSidecar) { console.error('journal 回滚含服务代码，重启以生效旧版'); restartSelf(); return; }
  startUpdateLoop(Math.min(3000, pollBaseMs), updateDisabled);
  let tasksTickBusy=false;
  setInterval(() => { if(tasksTickBusy) return; tasksTickBusy=true;
    coreData('tasks.tick', {}, { timeout: 30000 }).catch(e => console.error('定时任务检查失败（核心可能太旧，需装新版安装包）：', e?.message||e)).finally(()=>{tasksTickBusy=false;});
  }, 30_000);
  // 重启后版本确认：pending 的版本与代码内 VERSION 对上才算更新真生效
  coreData('app.confirmPending', {}, { timeout: 30000 }).then(({ body }) => {
    const out = body && body.body ? body.body : null;
    for (const line of (out && out.logs) || []) console.log(line);
  }).catch(() => {});
})();
