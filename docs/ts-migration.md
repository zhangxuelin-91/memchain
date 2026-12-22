# 前端 TypeScript 迁移（0.3.16 起）
现状：frontend/index.html 单文件 395KB，30 个 script 块、21 个 style 块，版本补丁叠加。
目标：app/ React+TS+Vite，构建产物 frontend-dist/，sidecar 静态托管、Tauri frontendDist 切换，
热更新包改为打包 frontend-dist 全部文件（publish-update 适配多文件）。
分步（每步逐项回归、UI 不变）：
1. 骨架+类型+API 客户端+窗口控制（已完成，build 通过）
2. 状态层：DB/localStorage 同步 -> src/lib/store.ts（zustand 或自研）
3. 组件迁移顺序：左栏会话树 -> 中栏对话/composer -> 右栏记忆 -> 设置六页 -> 链式控制台 -> 团队/插件/多智能体
4. 样式：21 个 style 块合并去重 -> src/styles/*.css
5. 切换：sidecar 优先托管 frontend-dist，旧 index.html 保留一版兜底；Tauri resources 改打包 dist
6. 删除单文件，热更新链切多文件包

> 2026-12-22 定版：Rust 为主 ≥70%，不用 Electron。见 docs/rust-architecture.md。
