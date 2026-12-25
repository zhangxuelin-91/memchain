// 0.4.31 Avery 0.4.27 调试通道「更新还是有问题，rust记忆引擎会断」
// 根因：health 与启动自动知识同步同在 aux 串行队列，壳看门狗
// 600ms 读超时连续判死杀整树，更新 tick 一并被杀、重启再堵。
import { readFileSync } from 'node:fs';
const root = new URL('..', import.meta.url).pathname;
const read = (p) => readFileSync(root + p, 'utf8');
const sidecar = read('sidecar/server.mjs');
const shell = read('src-tauri/src/main.rs');
const routes = read('memchain-core/src/routes.rs');
const manifest = JSON.parse(read('update/manifest.json'));
let pass = 0, fail = 0;
const ok = (n, c) => { c ? pass++ : (fail++, console.log('FAIL', n)); };
// health 专道+单飞缓存快答，不再排 aux 长任务后面
ok('health专道', sidecar.includes("channel: 'health'"));
ok('health快答350ms', sidecar.includes('delayMs(350)') && sidecar.includes('healthBodyFast'));
ok('health缓存标陈旧', sidecar.includes('healthStaleMs'));
ok('health不再走aux', !sidecar.includes("{ timeout: 1500, channel: 'aux' }"));
// 长任务移出 aux
ok('知识同步long道', sidecar.includes("'knowledge.sync', 'body', { timeout: 90000, channel: 'long' }"));
ok('转写voice道', sidecar.includes("channel: 'voice' }"));
ok('Skill扫描long道', sidecar.includes("{ timeout: 120000, channel: 'long' }"));
ok('直邀发送teamSend道', sidecar.includes("'team.inviteSend', 'body', { timeout: 15000, channel: 'teamSend', outdatedWhat"));
// 记忆/会话只读不排 chat/multi 后面过期
ok('记忆节点read道', sidecar.includes("'nodes.list', 'query', { channel: 'read' }"));
ok('记忆检索read道', sidecar.includes("channel: 'read' }]") && sidecar.includes("'memory.searchSession'"));
ok('multi专道', sidecar.includes("channel: 'multi' }"));
ok('exec专道', sidecar.includes("channel: 'exec' }"));
// 排队与执行分开计时 + chat 空闲续期
ok('排队执行分开计时', sidecar.includes('queueTimeoutMs') && sidecar.includes('armExec'));
ok('chat空闲续期', sidecar.includes('idleMs: 180000'));
// 先监听再恢复 + 重启杀 core 防孤儿
ok('先监听starting', sidecar.includes('starting: true') && sidecar.includes('startupDone'));
ok('重启杀core', sidecar.includes('killAllCores();'));
// 壳看门狗放宽
ok('壳health读超时1500', shell.includes('from_millis(1500)'));
ok('看门狗6轮', shell.includes('WATCHDOG_FAIL_LIMIT: u32 = 6'));
ok('壳等恢复90s', shell.includes('HEALTH_WAIT: Duration = Duration::from_secs(90)'));
ok('壳starting不导航', shell.includes('\\"starting\\":true'));
// 跨进程知识包按 mtime 重载 + 发现信标只 aux 广播
ok('知识包mtime重载', routes.includes('PACK_STAMP'));
ok('发现只aux广播', sidecar.includes("channel === 'aux'"));
const curVer = JSON.parse(read('app/package.json')).version;
ok('版本四处统一', sidecar.includes("VERSION = '" + curVer + "'")
  && read('src-tauri/Cargo.toml').includes('version = "' + curVer + '"')
  && read('src-tauri/tauri.conf.json').includes('"version": "' + curVer + '"'));
ok('manifest与当前版本一致 installer镜像含sha口径', manifest.version === curVer
  && /^\d+\.\d+\.\d+$/.test(manifest.installer?.version || '')
  && manifest.installer?.url?.includes('gh-proxy.com')
  && manifest.installer?.url?.includes('v' + manifest.installer.version));
ok('陈旧镜像不当已最新', read('crates/memchain-update/src/exec.rs').includes('镜像还没同步'));
ok('通道切换重排定时器', sidecar.includes('scheduleUpdateTick(0)'));
ok('tick预算480s', sidecar.includes('timeout: 480000'));
console.log(`update-core-disconnect-0430 ${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
