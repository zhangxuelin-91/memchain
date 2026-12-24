// 0.3.79 契约：左侧选中看得见、切插件等界面对话面板消失、
// skill/mcp 全盘检索（市面 agent 目录/配置，env 值不回传）。
import { readFileSync } from 'node:fs';
const ROOT = process.env.HOME + '/workspace/agent-memory-app/memchain';
const read = (p) => readFileSync(`${ROOT}/${p}`, 'utf8');
let pass = 0, fail = 0;
const check = (n, ok) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}`); ok ? pass++ : fail++; };
const sb = read('app/src/components/Sidebar.tsx');
const css = read('app/src/styles/sidebar.css');
const app = read('app/src/App.tsx');
const disc = read('crates/memchain-skills/src/discover.rs');
const core = read('memchain-core/src/main.rs');
const side = read('sidecar/server.mjs');
const api = read('app/src/lib/api.ts');
const plug = read('app/src/components/PluginsPanel.tsx');

check('图标栏选中态按界面', sb.includes("activePanel === n.key ? ' active'")
  && sb.includes('aria-pressed={activePanel === n.key}')
  && sb.includes('chatActive'));
check('选中黑底白图标+指示条', css.includes('.rail-btn.active{background:var(--ink)')
  && css.includes('.rail-btn.active::before'));
check('对话行选中左黑条', css.includes('.sessrow.active{background:var(--chip);box-shadow:inset 3px 0 0 var(--ink)}'));
check('点插件等收对话面板', sb.includes('onClick={() => { applyPanel(false); n.act(); }}')
  && sb.includes('if ((activePanel || settingsOpen) && panelOpen) applyPanel(false)'));
check('App 传当前界面', app.includes('activePanel={s.panel}')
  && app.includes('onShowChat='));
check('skill 已知目录表含各家', ['.claude', '.codex', '.agents', '.cursor',
  '.gemini', '.copilot', '.kiro', '.qwen', 'opencode', '.windsurf', '.trae']
  .every((d) => disc.includes(d)));
check('skill 全盘有界递归', disc.includes('scan_home_skills')
  && disc.includes('MAX_DIRS') && disc.includes('node_modules')
  && disc.includes('detect_skills_full'));
check('mcp 读各家配置', ['.claude.json', 'mcp_config.json', 'config.toml',
  'opencode.json', 'claude_desktop_config.json']
  .every((f) => disc.includes(f)) && disc.includes('discover_mcp'));
check('mcp env 只回键名', disc.includes('env_keys')
  && core.includes('"envKeys"') && !core.includes('m.env)'));
check('mcp.discover op+路由', core.includes('"mcp.discover" => handle_mcp_discover')
  && side.includes("'/api/mcp/discover', 'mcp.discover'"));
check('界面全盘检索 MCP 一键添加', api.includes('discoverMcp')
  && plug.includes('全盘检索 MCP') && plug.includes('一键添加'));
check('作用域面板显示发现未添加', app.includes('foundOnly')
  && app.includes('api.discoverMcp()'));
const chat = read('app/src/styles/chat.css');
check('刻度目录浮层协调', chat.includes('.turn-panel{right:10px;width:min(300px,72vw);padding:8px')
  && chat.includes('.turn-item.active{background:var(--chip)}'));
console.log(`\n${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
