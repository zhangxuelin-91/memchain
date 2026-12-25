// MCP 真工具环 + 作用域后端强制 + 团队连不上核查清单契约：
// 前端 setScope 整表同步 scope.set、chat 工具环真调用
// （不再明说不能调用）、health chatTools 能力位、加入失败
// 防火墙/AP 隔离/手动地址清单。运行：
// node tests/scope-mcp-tools-contract.mjs
import { readFileSync } from 'node:fs';
const ROOT = process.env.HOME + '/workspace/agent-memory-app/memchain';
const read = (p) => readFileSync(`${ROOT}/${p}`, 'utf8');
let pass = 0, fail = 0;
const ok = (n, c) => { c ? pass++ : (fail++, console.log('FAIL', n)); };

const api = read('app/src/lib/api.ts');
const store = read('app/src/store/useAppStore.ts');
const types = read('app/src/lib/types.ts');
const team = read('app/src/components/TeamPanel.tsx');
const sidecar = read('sidecar/server.mjs');
const routes = read('memchain-core/src/routes.rs');
const main = read('memchain-core/src/main.rs');
const mcp = read('crates/memchain-skills/src/mcp.rs');
const scope = read('crates/memchain-skills/src/scope.rs');

// 前端作用域同步后端真值
ok('api syncScopes 走 /api/scope', api.includes('export async function syncScopes')
  && api.includes("'/api/scope'"));
ok('setScope 整表同步', store.includes('void api.syncScopes(scopes)'));
ok('上线加载同步全表', store.includes('h.chatTools')
  && store.includes('api.syncScopes(get().scopes)'));
ok('types chatTools 能力位', types.includes('chatTools?: boolean'));
ok('sidecar scope 路由', sidecar.includes("['POST', '/api/scope', 'scope.set'")
  && sidecar.includes("['GET', '/api/scope', 'scope.get'"));
ok('core scope op 分发', main.includes('"scope.set" => routes::handle_scope_set')
  && main.includes('"scope.get" => routes::handle_scope_get'));

// 后端强制执行 + 真工具环
ok('health chatTools', routes.includes('("chatTools".into(), Json::Bool(true))'));
ok('chat 生效名单取交集', routes.includes('memchain_skills::effective_scope(&requested, cap.as_ref())'));
ok('工具环注册表连接', routes.includes('McpToolRegistry::connect_scoped'));
ok('工具环真调用回注', routes.includes('registry.execute(&call.name, &call.arguments)')
  && routes.includes('ChatMessage::tool_result'));
ok('不再明说不能调用 MCP', !routes.includes('当前聊天通道还没有 MCP 工具调用能力'));
ok('注册表只连作用域内', mcp.includes('pub fn connect_scoped')
  && mcp.includes('不在本会话 MCP 作用域内，未执行'));
ok('tools/list 分页发现', mcp.includes('nextCursor') && mcp.includes('"tools/list"'));
ok('tools/call 真调用', mcp.includes('"tools/call"'));
ok('只缩不扩纯逻辑', scope.includes('pub fn effective_scope')
  && scope.includes('pub fn scope_cap'));

// 团队连不上核查：防火墙/AP 隔离/手动地址兜底
ok('加入失败防火墙清单', team.includes('Windows 防火墙提示时选「允许访问」')
  && team.includes('AP 隔离挡设备互访'));
ok('查找失败 AP 隔离提示', team.includes('AP 隔离会挡发现'));
ok('队长侧防火墙提示保留', team.includes('选「允许访问」并勾选专用网络'));
ok('手动地址入口保留', team.includes('手动地址加入'));
ok('后端裸地址归一兜底', routes.includes('fn captain_base_of')
  && routes.includes('normalize_captain_url'));
ok('同机回环信标', read('crates/memchain-team/src/discover.rs')
  .includes('Ipv4Addr::LOCALHOST, DISCOVERY_PORT'));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
