// 超级申请地址解析契约（2026-12-27 比赛实机）：昵称未设时
// profile 名 member-xxx 与 UDP 信标主机名对不上、交换机挡
// 广播时，靠 profile 心跳自报 lanUrl 直发，不报没认准地址。
import { readFileSync } from 'node:fs';
let fail = 0;
const ok = (name, cond) => { console.log(cond ? 'ok' : 'FAIL', name); if (!cond) fail++; };
const collab = readFileSync('app/src/lib/teamCollab.ts', 'utf8');
const panel = readFileSync('app/src/components/TeamPanel.tsx', 'utf8');
ok('profile 带 lanUrl/peerId 字段', collab.includes('lanUrl: string;') && collab.includes('peerId: string;'));
ok('lanUrl 只认私网', collab.includes('sanitizeProfileLanUrl') && collab.includes('a === 192 && b === 168'));
ok('心跳上报 lanUrl', (panel.match(/lanUrl: lan\.status/g) || []).length >= 2);
ok('成员也检测本机地址', panel.includes('const needLan = true;'));
ok('申请首选 profile 地址', panel.includes('if (prof?.lanUrl) return prof.lanUrl;'));
ok('中转分配首选 profile 地址', panel.includes('const toUrl = prof?.lanUrl'));
ok('同意时现查地址', panel.includes('成员 lan 可能还没检测完'));
process.exit(fail ? 1 : 0);
