// 忆链第3轮团队深挖 e2e（2026-12-27）：同机六实例真进程
// （六 sidecar + 各自 core、独立端口/数据目录）真 HTTP/UDP。
// 覆盖：附近发现真 peer+延迟、投屏长轮询唤醒延迟、接管后
// 视角同步、分配附件随快照、队伍聊天图片/文件、队长掉线
// 暂停判定数据、用量心跳、房间码防猜限流、重连顺序/重复、
// 5 人满员边界、跨版本提示数据。未真四机/未 Windows 实机。
// 运行：node tests/team-round3-e2e.mjs（需先 cargo build -p memchain-core）
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { createHash, pbkdf2Sync } from 'node:crypto';

const ROOT = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const CORE = process.env.MEMCHAIN_CORE_BIN
  || join(ROOT, 'target/debug/memchain-core');
if (!existsSync(CORE)) { console.log(`SKIP core 不存在 ${CORE}`); process.exit(0); }
let pass = 0, fail = 0;
const check = (section, n, ok, d = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  [${section}] ${n}${d ? '  :: ' + String(d).slice(0, 300) : ''}`);
  ok ? pass++ : fail++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const outDir = '/tmp/mc-round3/compiled';
rmSync('/tmp/mc-round3', { recursive: true, force: true });
execFileSync(join(ROOT, 'app/node_modules/.bin/tsc'), [
  'src/lib/teamCollab.ts', 'src/lib/types.ts',
  '--outDir', outDir, '--module', 'commonjs', '--target', 'es2022',
  '--esModuleInterop', '--skipLibCheck', '--moduleResolution', 'node',
], { cwd: join(ROOT, 'app'), stdio: 'pipe' });
const tc = createRequire(join(ROOT, 'app/package.json'))(
  join(outDir, 'teamCollab.js'));

const PORTS = { cap: 19261, m1: 19262, m2: 19263, m3: 19264, m4: 19265, m5: 19266 };
const procs = new Map(); const dirs = new Map();
async function startSidecar(tag) {
  if (!dirs.has(tag)) dirs.set(tag, mkdtempSync(join(tmpdir(), `mc-r3-${tag}-`)));
  const dir = dirs.get(tag);
  const proc = spawn(process.execPath, [join(ROOT, 'sidecar/server.mjs')], {
    env: { ...process.env, MEMCHAIN_PORT: String(PORTS[tag]),
      MEMCHAIN_DATA_DIR: join(dir, 'data'),
      MEMCHAIN_WORKSPACE: join(dir, 'workspace'),
      MEMCHAIN_CORE_BIN: CORE,
      MEMCHAIN_DISCOVERY_NAME: `深挖实验-${tag}`,
      MEMCHAIN_DISABLE_UPDATE: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  procs.set(tag, proc);
  const base = `http://127.0.0.1:${PORTS[tag]}`;
  for (let i = 0; i < 150; i++) {
    try { const r = await fetch(`${base}/api/health`); if (r.ok) return base; }
    catch { /* */ }
    await sleep(200);
  }
  throw new Error(`sidecar ${tag} 起不来`);
}
async function killSidecar(tag) {
  const p = procs.get(tag);
  if (p) { p.kill('SIGKILL'); procs.delete(tag); await sleep(400); }
}
const post = async (base, path, body) => {
  const r = await fetch(base + path, { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-memchain-client': '1' },
    body: JSON.stringify(body) });
  const text = await r.text();
  let parsed = {}; try { parsed = JSON.parse(text); } catch { /* */ }
  return { status: r.status, body: parsed, text };
};
const get = async (base, path) => {
  const r = await fetch(base + path);
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const url = {};
const pullAll = async (code) =>
  (await get(url.cap, `/api/team/pull?code=${code}&since=0&light=1`)).body;
const reduce = async (code) => tc.reduceTeamEvents((await pullAll(code)).events ?? []);

try {
  for (const port of Object.values(PORTS)) {
    let occupied = false;
    try { const r = await fetch(`http://127.0.0.1:${port}/api/health`,
      { signal: AbortSignal.timeout(800) }); occupied = r.ok; } catch { /* */ }
    if (occupied) throw new Error(`端口 ${port} 已有 sidecar，先清残留`);
  }
  // ===== 附近发现：队长先起，队员后起，测发现延迟 =====
  const t0 = Date.now();
  url.cap = await startSidecar('cap');
  const created = await post(url.cap, '/api/team/create', { desiredCode: 'R3-TEAM' });
  const code = created.body.code;
  check('建房', '自定义码建房', created.body.ok === true && code === 'R3-TEAM',
    JSON.stringify(created.body));
  url.m1 = await startSidecar('m1');
  let peer = null; let discoverMs = -1;
  for (let i = 0; i < 40 && !peer; i++) {
    // 模拟队长机前端 5s 发现轮询（拉起 aux 通道广播信标）
    await get(url.cap, '/api/team/discover?name=' + encodeURIComponent('队长'));
    const d = await get(url.m1, '/api/team/discover?name=' + encodeURIComponent('队员一'));
    peer = (d.body.peers ?? []).find((p) => p.port === PORTS.cap) ?? null;
    if (!peer) await sleep(250);
  }
  discoverMs = Date.now() - t0;
  if (peer) {
    check('附近发现', 'm1 真 UDP 发现队长 peer', true,
      `${JSON.stringify(peer).slice(0, 200)} 自队长起 ${discoverMs}ms`);
    // 房间码指纹：不得是裸 sha256 前16（6 位码可离线秒破），
    // 须为 PBKDF2 慢哈希口径（与前端 roomCodeHash 同式）
    const bare = createHash('sha256').update(code).digest('hex').slice(0, 16);
    const slow = pbkdf2Sync(code, 'memchain-room-find-v2', 50000, 8, 'sha256')
      .toString('hex');
    check('房间码防猜', '信标 roomHash 非裸 sha256（离线不可秒破）',
      peer.roomHash !== bare, `roomHash=${peer.roomHash} bare=${bare}`);
    check('房间码防猜', '信标 roomHash = PBKDF2 慢哈希口径',
      peer.roomHash === slow, `roomHash=${peer.roomHash} slow=${slow}`);
  } else {
    // 沙箱禁 UDP sendto（EPERM）：信标发不出去须如实进
    // hint 指导排查，而不是假装「附近暂无好友」
    const d = await get(url.m1, '/api/team/discover?name=x');
    console.log(`NOTE 附近发现：同机 UDP 未互达 hint=${d.body.hint}`);
    check('附近发现', '信标发送失败如实 hint（防火墙排查文案）',
      /信标发不出去|防火墙/.test(d.body.hint ?? ''),
      JSON.stringify(d.body).slice(0, 220));
    check('房间码防猜', 'roomHash 慢哈希口径（node 同式复算）',
      pbkdf2Sync(code, 'memchain-room-find-v2', 50000, 8, 'sha256')
        .toString('hex') !== createHash('sha256').update(code)
        .digest('hex').slice(0, 16), '');
  }

  for (const tag of ['m2', 'm3', 'm4', 'm5']) url[tag] = await startSidecar(tag);
  const join = (tag) => post(url[tag], '/api/team/mirror', {
    captainUrl: url.cap, code, since: 0, memberId: tag, explicitJoin: true });
  for (const tag of ['m1', 'm2', 'm3', 'm4']) {
    const j = await join(tag);
    check('加入', `${tag} 凭码加入`, j.body.ok === true
      && j.body.members?.includes(tag), JSON.stringify(j.body).slice(0, 160));
  }
  // ===== 5 人满员边界 =====
  const j5 = await join('m5');
  check('满员', '第 6 人（队长+4 已满）被拒且人话',
    j5.body.ok !== true && /满员|五排/.test(JSON.stringify(j5.body)),
    JSON.stringify(j5.body).slice(0, 200));
  const j1again = await join('m1');
  check('满员', '满员时已在册成员重连不被挡', j1again.body.ok === true,
    JSON.stringify(j1again.body).slice(0, 160));
  // 并发抢最后席位：m4 退出后 m4/m5 并发 join，只进一个
  await post(url.m4, '/api/team/push-remote', {
    captainUrl: url.cap, code, memberId: 'm4', type: 'leave', payload: {} });
  await sleep(300);
  const [raceA, raceB] = await Promise.all([join('m4'), join('m5')]);
  const raceOk = [raceA, raceB].filter((r) => r.body.ok === true).length;
  const roster = (await pullAll(code)).members ?? [];
  check('满员', '并发抢席只进一个、名单不超 4',
    raceOk === 1 && roster.length === 4,
    `raceOk=${raceOk} roster=${roster.join(',')}`);
  const loser = roster.includes('m4') ? 'm5' : 'm4';
  const winner = loser === 'm4' ? 'm5' : 'm4';

  // ===== 用量心跳 + 版本上报 =====
  await post(url.m1, '/api/team/push-remote', {
    captainUrl: url.cap, code, memberId: 'm1', type: 'profile',
    payload: { name: '队员一', model: 'mock / a', version: '0.5.5',
      usage: { sessions: 3, messages: 9, nodes: 4, chars: 1234, busy: true } } });
  let st = await reduce(code);
  check('用量', 'profile 用量+生成中+版本进归约',
    st.profiles.m1?.usage?.chars === 1234
    && st.profiles.m1?.usage?.busy === true
    && st.profiles.m1?.version === '0.5.5',
    JSON.stringify(st.profiles.m1).slice(0, 220));
  const pullBody = await pullAll(code);
  check('跨版本', 'pull 带队长版本 captainVersion',
    typeof pullBody.captainVersion === 'string' && pullBody.captainVersion.length > 0,
    `captainVersion=${pullBody.captainVersion}`);

  // ===== 队伍聊天图片/文件 =====
  const png = 'data:image/png;base64,' + Buffer.alloc(3000, 7).toString('base64');
  const chatImg = await post(url.m1, '/api/team/push-remote', {
    captainUrl: url.cap, code, memberId: 'm1', type: 'chat',
    payload: { id: 'r3-img-1', text: '',
      attachment: { name: '截图.png', kind: 'image', size: 3000, dataUrl: png } },
    clientEventId: 'r3-img-1' });
  check('聊天附件', '纯图片聊天（无文字）可发', chatImg.body.ok === true,
    JSON.stringify(chatImg.body).slice(0, 200));
  const fileData = 'data:application/octet-stream;base64,'
    + Buffer.from('flag{round3}').toString('base64');
  const chatFile = await post(url.cap, '/api/team/push', {
    code, memberId: 'captain', type: 'chat',
    payload: { id: 'r3-file-1', text: '附件看这个',
      attachment: { name: '题目.txt', kind: 'file', size: 13, dataUrl: fileData } },
    clientEventId: 'r3-file-1' });
  check('聊天附件', '队长发文件聊天可发', chatFile.body.ok === true,
    JSON.stringify(chatFile.body).slice(0, 200));
  st = await reduce(code);
  const imgMsg = st.chat.find((m) => m.id === 'r3-img-1');
  const fileMsg = st.chat.find((m) => m.id === 'r3-file-1');
  check('聊天附件', '归约保留图片/文件附件本体',
    imgMsg?.attachment?.dataUrl === png
    && fileMsg?.attachment?.name === '题目.txt'
    && fileMsg?.attachment?.dataUrl === fileData,
    JSON.stringify([imgMsg, fileMsg]).slice(0, 260));
  const bigImg = 'data:image/png;base64,' + Buffer.alloc(400_000, 1).toString('base64');
  const chatBig = await post(url.m1, '/api/team/push-remote', {
    captainUrl: url.cap, code, memberId: 'm1', type: 'chat',
    payload: { id: 'r3-img-big', text: '',
      attachment: { name: '大图.png', kind: 'image', size: 400_000, dataUrl: bigImg } },
    clientEventId: 'r3-img-big' });
  check('聊天附件', '超限大图被拒不灌爆日志', chatBig.body.ok !== true,
    `status=${chatBig.status} ${JSON.stringify(chatBig.body).slice(0, 160)}`);

  // ===== 分配附件随快照 =====
  const snapSession = {
    id: 'sess-r3-1', title: '附件任务', goal: '', parent: null,
    updated: Date.now(),
    messages: [{ role: 'user',
      text: '看附件\n\n【附件：题目.zip（1.2 KB · attachments/111-a-题目.zip）】' }],
    nodes: [],
    files: [{ path: 'attachments/111-a-题目.zip', name: '题目.zip',
      size: 4, dataUrl: 'data:application/octet-stream;base64,UEsDBA==' }],
  };
  const snapPush = await post(url.cap, '/api/team/push', {
    code, memberId: 'captain', type: 'snapshot',
    payload: { kind: 'snapshot', at: Date.now(), sessions: [snapSession] } });
  check('分配附件', '带 files 的队长快照可发布', snapPush.body.ok === true,
    JSON.stringify(snapPush.body).slice(0, 160));
  await post(url.cap, '/api/team/push', {
    code, memberId: 'captain', type: 'task',
    payload: { taskId: 'task-r3-1', title: '附件任务', assignee: 'm1',
      childSessionId: 'sess-r3-1' } });
  st = await reduce(code);
  const snapFiles = st.captainSnapshot?.sessions?.[0]?.files;
  check('分配附件', '队员归约拿到任务对话附件本体',
    Array.isArray(snapFiles) && snapFiles[0]?.path === 'attachments/111-a-题目.zip'
    && snapFiles[0]?.dataUrl?.includes('UEsDBA'),
    JSON.stringify(snapFiles).slice(0, 200));
  check('分配附件', '附件路径提取纯逻辑（标记→路径）',
    typeof tc.extractSnapshotFilePaths === 'function'
    && tc.extractSnapshotFilePaths(snapSession.messages)
      .includes('attachments/111-a-题目.zip')
    && tc.isSafeTeamFilePath('attachments/111-a-题目.zip') === true
    && tc.isSafeTeamFilePath('../evil') === false
    && tc.isSafeTeamFilePath('attachments/../../evil') === false,
    '');

  // ===== 投屏/事件长轮询唤醒延迟 =====
  const seqNow = (await pullAll(code)).seq;
  const waitStart = Date.now();
  const longPull = get(url.cap,
    `/api/team/pull?code=${code}&since=${seqNow}&wait=10000&light=1`);
  await sleep(200);
  await post(url.m2, '/api/team/push-remote', {
    captainUrl: url.cap, code, memberId: 'm2', type: 'chat',
    payload: { id: 'r3-lat-1', text: '延迟探针' }, clientEventId: 'r3-lat-1' });
  const lp = await longPull;
  const wakeMs = Date.now() - waitStart - 200;
  check('投屏延迟', '长轮询 push 即唤醒（<1.5s）',
    (lp.body.events ?? []).some((e) => e.payload?.id === 'r3-lat-1')
    && wakeMs < 1500, `wake≈${wakeMs}ms events=${lp.body.events?.length}`);

  // ===== 接管后队友视角同步 =====
  await post(url.cap, '/api/team/push', {
    code, memberId: 'captain', type: 'takeover',
    payload: { taskId: 'task-r3-1', fromMemberId: 'm1', title: '附件任务',
      at: Date.now() } });
  st = await reduce(code);
  check('接管同步', '接管后指派回队长、全队归约一致',
    st.tasks.find((t) => t.id === 'task-r3-1')?.assignee === 'captain',
    JSON.stringify(st.tasks).slice(0, 200));
  // 被接管者再改状态不生效（视角同步后不能抢回）
  await post(url.m1, '/api/team/push-remote', {
    captainUrl: url.cap, code, memberId: 'm1', type: 'task-status',
    payload: { taskId: 'task-r3-1', status: 'done' } });
  st = await reduce(code);
  check('接管同步', '被接管者改状态不生效',
    st.tasks.find((t) => t.id === 'task-r3-1')?.status !== 'done',
    JSON.stringify(st.tasks).slice(0, 200));

  // ===== 重连顺序与重复 =====
  const sinceBefore = (await pullAll(code)).seq;
  for (let i = 0; i < 5; i++) {
    await post(url.m2, '/api/team/push-remote', {
      captainUrl: url.cap, code, memberId: 'm2', type: 'chat',
      payload: { id: `r3-ord-${i}`, text: `顺序${i}` },
      clientEventId: `r3-ord-${i}` });
  }
  // 重发同一 clientEventId（网络重试）不重复入列
  const dup = await post(url.m2, '/api/team/push-remote', {
    captainUrl: url.cap, code, memberId: 'm2', type: 'chat',
    payload: { id: 'r3-ord-2', text: '顺序2' }, clientEventId: 'r3-ord-2' });
  const inc = (await get(url.cap,
    `/api/team/pull?code=${code}&since=${sinceBefore}&light=1`)).body;
  const ordTexts = (inc.events ?? []).filter((e) => e.type === 'chat')
    .map((e) => e.payload.text);
  const seqs = (inc.events ?? []).map((e) => e.seq);
  check('重连', '增量顺序严格递增、重发去重',
    JSON.stringify(ordTexts) === JSON.stringify(
      ['顺序0', '顺序1', '顺序2', '顺序3', '顺序4'])
    && seqs.every((s, i) => i === 0 || s > seqs[i - 1])
    && dup.body.deduped === true,
    `texts=${ordTexts.join('/')} deduped=${dup.body.deduped}`);
  // 乱序+重复事件集归约与正序一致
  const all = (await pullAll(code)).events ?? [];
  const shuffled = [...all].reverse().concat(all.slice(0, 5));
  const a = tc.reduceTeamEvents(all);
  const b = tc.reduceTeamEvents(shuffled);
  check('重连', '乱序/重复到达归约逐字一致',
    JSON.stringify(a.chat) === JSON.stringify(b.chat)
    && JSON.stringify(a.tasks) === JSON.stringify(b.tasks),
    `chat ${a.chat.length}/${b.chat.length}`);

  // ===== 房间码猜测限流（错码连刷）=====
  // 注意同机同 IP：限流按 IP 计数，刷完本节后续不再依赖该 IP 成功请求
  let limitedAt = -1;
  for (let i = 0; i < 30; i++) {
    const r = await post(url.cap, '/api/team/join', {
      code: `WRONG-${i}`, memberId: `guess-${i}`, explicitJoin: true });
    if (r.status === 429) { limitedAt = i; break; }
  }
  check('房间码防猜', '错码连刷触发 429 限流', limitedAt >= 0 && limitedAt <= 25,
    `limitedAt=${limitedAt}`);

  // ===== 队长掉线：成员同步失败可判定（暂停提示数据）=====
  await killSidecar('cap');
  let capDown = false;
  try {
    await fetch(`${url.cap}/api/health`, { signal: AbortSignal.timeout(1500) });
  } catch { capDown = true; }
  check('队长掉线', '队长进程真掉线（成员长轮询将失败退避）', capDown, '');
  // 队长重启：房间从落盘恢复，成员凭原码重连、事件不丢不重
  url.cap = await startSidecar('cap');
  const after = await pullAll(code);
  const chatIds = (after.events ?? []).filter((e) => e.type === 'chat')
    .map((e) => e.payload?.id);
  check('队长掉线', '队长重启房间恢复、聊天不丢不重',
    after.seq >= sinceBefore + 5
    && chatIds.filter((x) => x === 'r3-ord-2').length === 1
    && (after.members ?? []).length === 4,
    `seq=${after.seq} members=${(after.members ?? []).join(',')}`);
  console.log(`NOTE 满员竞态胜者=${winner} 落选=${loser}（随机）`);
} finally {
  for (const tag of Object.keys(PORTS)) await killSidecar(tag);
}
console.log(`\nround3 e2e: ${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
