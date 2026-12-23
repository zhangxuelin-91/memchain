// 团队局域网队长地址 · 纯逻辑镜像段（保留 JS，理由见下）：
// A sidecar [lan] 镜像纯逻辑（与 Rust memchain-team lan 同用例表）
// B 前端 api.ts normalizeCaptainUrl 镜像（同 Rust 用例表）+
//   teamLanAddress 客户端契约 + 坏队长地址本机拦截
// 原 C 段（真起 sidecar：lan-address 形状/实际端口/查不到
// ipconfig 指引，非本机请求门禁只放行 team join/pull 其余
// 403）已等价迁移到 memchain-core/tests/team_lan.rs 并从
// 本文件删除，避免双份维护。A/B 段被测对象就是 sidecar JS
// 镜像与前端 TS 本身（抽 [lan] 段真跑、tsc 编译 api.ts
// 打桩 fetch 真跑），Rust 测原版/副本抓不到镜像漂移，故
// 如实保留 JS，不弱化不断言。运行：node tests/team-lan-address.mjs
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFileSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = process.env.HOME + '/workspace/agent-memory-app/memchain';
let pass = 0, fail = 0;
const check = (n, ok, d = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  :: ' + d : ''}`);
  ok ? pass++ : fail++;
};

// ---------- A. sidecar [lan] 镜像 ----------
const serverSrc = readFileSync(join(ROOT, 'sidecar/server.mjs'), 'utf8');
const lanStart = serverSrc.indexOf('// [lan:start]');
const lanEnd = serverSrc.indexOf('// [lan:end]');
check('sidecar 有 [lan] 镜像段', lanStart >= 0 && lanEnd > lanStart);
const lan = new Function(
  serverSrc.slice(lanStart, lanEnd)
  + '\nreturn { rankLanAddresses, isVirtualAdapterName,'
  + ' isLoopbackRemote, isLanAllowedRequest };',
)();
const entry = (name, address, extra = {}) => ({
  name, address, family: 'IPv4', internal: false, ...extra,
});
{
  const ranked = lan.rankLanAddresses([
    entry('VMware Network Adapter VMnet8', '192.168.80.1'),
    entry('vEthernet (WSL)', '172.28.0.1'),
    entry('WLAN', '192.168.1.5'),
    entry('以太网', '10.1.2.3'),
    entry('Loopback Pseudo-Interface 1', '127.0.0.1'),
    entry('WLAN', '169.254.1.2'),
    entry('Tailscale', '100.64.0.1'),
    entry('WLAN', '8.8.8.8'),
    entry('WLAN', '172.32.0.1'),
    entry('WLAN', '192.168.1.99', { family: 'IPv6' }),
    entry('lo', '192.168.9.9', { internal: true }),
  ], 17890);
  check('排序：物理192 > 物理10 > 虚拟192 > 虚拟172，回环/链路本地/CGNAT/公网/IPv6/internal 全排除',
    JSON.stringify(ranked.map((a) => a.url)) === JSON.stringify([
      'http://192.168.1.5:17890', 'http://10.1.2.3:17890',
      'http://192.168.80.1:17890', 'http://172.28.0.1:17890',
    ]) && ranked[0].virtual === false && ranked[2].virtual === true,
    JSON.stringify(ranked));
  const dedup = lan.rankLanAddresses([
    entry('VMware Network Adapter VMnet1', '192.168.1.5'),
    entry('WLAN', '192.168.1.5'),
    entry('WLAN 2', '192.168.1.6'),
  ], 18090);
  check('同 IP 去重留物理网卡，url 用实际端口',
    dedup.length === 2 && dedup[0].name === 'WLAN'
      && dedup[0].url === 'http://192.168.1.5:18090',
    JSON.stringify(dedup));
  check('虚拟网卡名判定与 Rust 同表',
    ['VMware Network Adapter VMnet8', 'VirtualBox Host-Only Network',
      'vEthernet (Default Switch)', 'DockerNAT', 'Meta', 'Clash TUN',
      'Tailscale', '蓝牙网络连接', '以太网 2 (Hyper-V)']
      .every((n) => lan.isVirtualAdapterName(n))
    && ['WLAN', '以太网', 'Wi-Fi', 'Ethernet', '本地连接', 'en0']
      .every((n) => !lan.isVirtualAdapterName(n)));
  check('回环判定（含 IPv4-mapped）',
    lan.isLoopbackRemote('127.0.0.1') && lan.isLoopbackRemote('::1')
      && lan.isLoopbackRemote('::ffff:127.0.0.1')
      && !lan.isLoopbackRemote('192.168.1.6')
      && !lan.isLoopbackRemote('::ffff:192.168.1.6')
      && !lan.isLoopbackRemote(undefined));
  check('局域网只放行 team join/pull',
    lan.isLanAllowedRequest('GET', '/api/team/pull')
      && lan.isLanAllowedRequest('POST', '/api/team/join')
      && !lan.isLanAllowedRequest('GET', '/api/team/lan-address')
      && !lan.isLanAllowedRequest('POST', '/api/team/create')
      && !lan.isLanAllowedRequest('POST', '/api/team/push')
      && !lan.isLanAllowedRequest('GET', '/api/sessions')
      && !lan.isLanAllowedRequest('POST', '/api/exec'));
}

// ---------- B. api.ts 镜像与客户端 ----------
const outDir = '/tmp/mc-team-lan/compiled';
rmSync('/tmp/mc-team-lan', { recursive: true, force: true });
execFileSync(`${ROOT}/app/node_modules/.bin/tsc`, [
  'src/lib/api.ts', 'src/lib/types.ts',
  '--outDir', outDir, '--module', 'commonjs', '--target', 'es2022',
  '--esModuleInterop', '--skipLibCheck', '--moduleResolution', 'node',
], { cwd: `${ROOT}/app`, stdio: 'pipe' });
symlinkSync(`${ROOT}/app/node_modules`, `${outDir}/node_modules`, 'dir');
const api = createRequire(`${ROOT}/app/package.json`)(`${outDir}/api.js`);
{
  // 与 Rust lan::normalize_captain_url_contract 同一张表
  const cases = [
    ['192.168.1.5:17890', 'http://192.168.1.5:17890'],
    ['http://192.168.1.5:17890', 'http://192.168.1.5:17890'],
    ['http://192.168.1.5:17890/', 'http://192.168.1.5:17890'],
    ['http://192.168.1.5:17890/api/team/pull?code=123456',
      'http://192.168.1.5:17890'],
    ['192.168.1.5', 'http://192.168.1.5:17890'],
    ['https://captain.example.com', 'https://captain.example.com'],
    ['HTTPS://Captain-PC:8443/', 'https://captain-pc:8443'],
    ['localhost:17890', 'http://localhost:17890'],
    ['  10.0.0.8:17890  ', 'http://10.0.0.8:17890'],
    ['[::1]:17890', 'http://[::1]:17890'],
    ['', null], ['   ', null], ['192.168.1.5 :17890', null],
    ['ftp://192.168.1.5:17890', null],
    ['http://user:pass@192.168.1.5:17890', null],
    ['192.168.1.5:99999', null], ['192.168.1.5:0', null],
    ['192.168.1.5:abc', null], ['http://:17890', null], ['::1', null],
  ];
  const bad = cases.filter(([input, want]) =>
    api.normalizeCaptainUrl(input) !== want);
  check('normalizeCaptainUrl 与 Rust 同表等价', bad.length === 0,
    JSON.stringify(bad));

  let fetched = '';
  globalThis.fetch = async (path) => {
    fetched = String(path);
    return new Response(JSON.stringify({
      ok: true, port: 17890,
      urls: ['http://192.168.1.5:17890'],
      addresses: [{ name: 'WLAN', address: '192.168.1.5',
        url: 'http://192.168.1.5:17890', virtual: false }],
      hint: '',
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const info = await api.teamLanAddress();
  check('teamLanAddress 客户端契约',
    fetched === '/api/team/lan-address' && info.port === 17890
      && info.urls[0] === 'http://192.168.1.5:17890'
      && info.addresses[0].name === 'WLAN'
      && info.addresses[0].virtual === false,
    JSON.stringify(info));

  let mirrorFetched = false;
  globalThis.fetch = async () => {
    mirrorFetched = true;
    return new Response('{}', { status: 200 });
  };
  const err = await api.teamMirror({
    captainUrl: '不是地址!!', code: '123456', memberId: 'm1',
  }).catch((e) => e);
  check('坏队长地址本机拦截不发请求',
    err instanceof api.ApiError && /队长机地址不对/.test(err.message)
      && !mirrorFetched,
    String(err && err.message));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
