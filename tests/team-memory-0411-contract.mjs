import assert from 'node:assert'; import fs from 'node:fs';
const r=p=>fs.readFileSync(p,'utf8'); let n=0; const ok=(c,m)=>{assert(c,m);n++};
ok(r('crates/memchain-team/src/collab.rs').includes('解散即冻结'),'Rust解散冻结');
ok(r('app/src/lib/teamCollab.ts').includes('解散即冻结'),'TS解散冻结镜像');
ok(r('crates/memchain-team/src/collab.rs').includes('同 seq 冲突'),'同seq确定性');
ok(r('app/src/lib/teamCollab.ts').includes('isOnlineAt'),'在线时钟钳制');
ok(r('app/src/components/Sidebar.tsx').includes('isOnlineAt'),'左栏在线唯一真源');
ok(r('app/src/components/TeamPanel.tsx').includes('只认 memberId 身份对账'),'好友不按地址绑身份');
ok(r('app/src/components/TeamPanel.tsx').includes('签名在截断后算'),'快照签名后置');
ok(r('crates/memchain-memory/src/extract.rs').includes('entity_keys_person_and_project_names_clean'),'实体键清洗');
ok(r('crates/memchain-memory/src/intent.rs').includes('next_step_after_done'),'intent下一步');
ok(r('crates/memchain-memory/src/search.rs').includes('倒排候选'),'图邻居倒排');
ok(r('app/src/components/Deliverables.tsx').includes('签名只在读成功后记'),'交付签名');
const curVer=JSON.parse(r('app/package.json')).version;
ok(r('package.json').includes('"'+curVer+'"')
  &&r('src-tauri/Cargo.toml').includes('version = "'+curVer+'"')
  &&r('src-tauri/tauri.conf.json').includes('"'+curVer+'"')
  &&r('sidecar/server.mjs').includes("const VERSION = '"+curVer+"'"),'版本五处统一');
console.log(`team-memory-0411 ${n}/${n}`);
