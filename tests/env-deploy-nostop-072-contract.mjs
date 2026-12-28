// 0.7.2 契约：环境自检自动部署/WSL 路由/不停不停/禁判无解。
// Avery 实机 0.7.0：缺环境不会部署、跑着总停、总说没有解。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { detectNoSolutionClaim, guardConclusion } from '../sidecar/solution-gate.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8');
let n = 0;
const check = (name, cond) => { n++; assert.ok(cond, name); };

// 禁判无解扩充措辞
for (const t of ['这道题解不出来', '搞不定，放弃吧', '只能放弃了',
  '到此为止吧', '无从下手', "I can't solve this, give up"]) {
  check(`拦无解措辞: ${t}`, detectNoSolutionClaim(t) !== null);
}
check('方向级放弃放行', detectNoSolutionClaim('放弃该方向，换假设') === null);
const g = guardConclusion('这题解不出来，放弃吧', { facts: [], intents: [], toolEvents: [] });
check('门控改写未突破', g.intercepted && g.text.includes('未突破')
  && !g.text.includes('解不出来'));

// 环境部署接线（core）
const routes = read('memchain-core/src/routes.rs');
check('env_install 工具定义', routes.includes('f("env_install"'));
check('env_install 内置名单', routes.includes('"env_check" | "env_install"'));
check('run_command shell 路由参数', routes.includes('"shell":{"type":"string"'));
check('缺工具自动部署重试', routes.includes('missing_tool_from_output')
  && routes.includes('部署后重试原命令'));
check('env_check WSL 真探测', routes.includes('detect_wsl_distro')
  && routes.includes('可用（WSL'));
check('env_check need 缺什么部署什么', routes.includes('env_check need 点名需要'));
check('部署失败明说替代', routes.includes('不假装已装')
  && routes.includes('MEMCHAIN_NEED_SUDO_PASSWORD'));
check('提示词不停问自动部署', routes.includes('不要停下来问用户：env_install 直接自动部署'));

const env = read('memchain-core/src/envdeploy.rs');
check('WSL 清单解析', env.includes('parse_wsl_list') && env.includes('docker-desktop'));
check('安装计划三路', env.includes('wsl-apt') && env.includes('winget')
  && env.includes('native-pip'));
check('命令自动路由', env.includes('route_command') && env.includes('Linux 工具/bash 语法走 WSL'));
check('缺失工具解析', env.includes('不是内部或外部命令')
  && env.includes('ModuleNotFoundError'));

const exec = read('memchain-core/src/exec.rs');
check('exec_routed WSL 拼装', exec.includes('exec_routed') && exec.includes('wsl_wrap'));
check('部署超时上限 600s', exec.includes('from_secs(600)'));

// 不停不停
const cont = read('crates/memchain-agent/src/continuation.rs');
check('零突破换思路不停', cont.includes('ContinueDecision::Pivot')
  || cont.includes('Pivot { pivot_round'));
check('关键点进展货币', cont.includes('record_round_ex')
  && cont.includes('window_keypoints'));
check('重复失败拦截', cont.includes('RepeatFailureTracker')
  && cont.includes('重复失败拦截'));
check('两处工具环接 Pivot', (routes.match(/ContinueDecision::Pivot/g) || []).length >= 2);
check('收尾禁无解话术', routes.includes('只能报「未突破」'));

const execute = read('crates/memchain-agent/src/execute.rs');
check('剪枝不误杀有进展路', execute.includes('prune_fact_baseline'));

const gate = read('crates/memchain-agent/src/solution_gate.rs');
check('Rust 门控措辞扩充', gate.includes('解不出来') && gate.includes('放弃吧'));

console.log(`env-deploy-nostop-072: ${n}/${n} 通过`);
