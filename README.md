# Rin

跨会话项目经验记忆的独立 CLI —— 像 git 一样使用的可执行程序 `rin`。

任何 agent（Claude Code / Cursor / 其他）配置 rin 路径后即可通过 shell 调用读写记忆。
存储格式与路径约定和 harness 里的 memory 集成完全共享（`<cwd>/.dsh-memory` + `~/.dsh/memory`），
harness 集成保留为"智能前端"，本仓库是存储核心的独立实现。

## 当前状态（2026-08-14）

阶段 1（GitBackend 解耦）与阶段 2（MemoryService core）完成：

- `src/git-backend.ts` — 存储核心，**零框架依赖**。唯一运行时钩子是构造注入的 `SpawnFn`
  （`(argv, cwd, options?) => Promise<{code, stdout, stderr}>`），git 命令知识（flag 顺序、
  身份注入、index.lock 重试）全部在 core 内。
- `src/node-spawn.ts` — Node `child_process` 适配器（`createNodeSpawn()`）。
- `src/memory-service.ts` — 记忆语义层：remember/read/list/search/timeline/
  branch/checkout/merge/archive/remove/unarchive + chain 视图（ancestorStores/
  listChain/loadChain/readChain/searchChain）+ nodePath/branchNameError 校验 +
  serializeWrite 写锁（文件变更+commit 原子化）。构造注入 GitBackend 与 centralRoot。
- `src/types.ts` / `src/index.ts` — 数据模型与聚合导出。
- 测试：`tests/git-backend.test.ts`（15 用例）+ `tests/memory-service.test.ts`（25 用例），
  全部真实 git 冒烟，共 40 个用例全绿。测试用临时 centralRoot，不碰真实 `~/.dsh/memory`。

环境要求：Node ≥ 24（原生 TypeScript type-stripping，无需编译即可跑测试）。

## 命令

```sh
npm run typecheck   # tsc --noEmit
npm test            # node --test（真实 git 冒烟）
```

## 路线

1. ✅ GitBackend 解耦（spawn 构造注入，零 Cordis 依赖）
2. ✅ MemoryService 存储逻辑（remember/read/list/search/timeline/branch/checkout/merge/
   archive/remove/unarchive + serializeWrite 写锁 + chain 视图）
3. ⬜ `rin` CLI：子命令解析 + 人类可读 / `--json` 双输出，scope 解析（cwd 祖先链 + central）
4. ⬜ 分发：npm 全局包 → Node SEA 单文件
5. ⬜ harness 插件保留现状，CLI 稳定后切 core 去重
6. ⬜ 测试：CLI 端到端冒烟

详见 central 记忆 `handoff/rin-standalone-cli`。
