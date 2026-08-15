# Rin

**给 agent 的跨会话记忆系统。** 一个 126MB 的单文件 `rin.exe`，让任何 AI（Claude Code /
Cursor / 其他）在项目里读写持久记忆——新会话不用重新解释背景，多个 agent 共享同一个
记忆池。

> **开源状态（2026-08）**：本仓库以 **GPL-3.0-or-later** 协议开源（见 [LICENSE](./LICENSE)）。
> 第三方组件（内嵌 Node.js、MinGit 等）的许可证声明见 [THIRD-PARTY-NOTICES](./THIRD-PARTY-NOTICES.md)。

- **跨会话记忆**：`rin remember` 一条命令沉淀项目经验，下一个会话直接 `rin list` / `rin read` / `rin search` 接上
- **换 agent 无痛接续**：记忆在独立存储层，不绑定任何 agent 软件——这个 agent 额度用完/换个工具，开另一个 agent `rin status` + `rin read handoff/xxx` 就能无缝接手（交接单机制专为此设计）
- **多 agent 共享**：同项目的所有 AI 用同一个记忆库，不重复劳动
- **隐私隔离**：记忆库与代码仓库强制隔离，推代码到 GitHub 也不会带出记忆
- **零依赖**：单文件自带运行环境（免 Node、免 git），拷走即用；新会话 AI 跑 `rin guide` 自学习
- **内置代码管理**：附带完整 git（`rin git ...`），需要时也能管代码版本

存储格式与路径约定和 harness 里的 memory 集成完全共享（`<cwd>/.dsh-memory` + `~/.dsh/memory`），
harness 集成保留为"智能前端"，本仓库是存储核心的独立实现。

## 当前状态（2026-08-14）

阶段 1（GitBackend 解耦）、阶段 2（MemoryService core）、阶段 3（rin CLI）、
阶段 4a（本地全局安装）完成：

- `src/git-backend.ts` — 存储核心，**零框架依赖**。唯一运行时钩子是构造注入的 `SpawnFn`
  （`(argv, cwd, options?) => Promise<{code, stdout, stderr}>`），git 命令知识（flag 顺序、
  身份注入、index.lock 重试）全部在 core 内。含 logFile/logAll/diffFile。
- `src/node-spawn.ts` — Node `child_process` 适配器（`createNodeSpawn()`）。
- `src/memory-service.ts` — 记忆语义层：remember/read/list/search/timeline/
  branch/checkout/merge/archive/remove/unarchive + chain 视图（ancestorStores/
  listChain/loadChain/readChain/searchChain）+ nodePath/branchNameError 校验 +
  写锁：进程内 serializeWrite（文件变更+commit 原子化）+ **跨进程写锁**
  （temp 目录 `rin-<hash>.lock`，30s 陈旧回收——多 agent 并发写同一 store 安全）。
- `src/cli.ts` — `rin` 可执行程序：22 个子命令（remember/read/list/search/timeline/
  branch/branches/checkout/merge/archive/unarchive/remove/log/diff/init/scope/
  script add|list|show|run|rm|refresh/help/version），人类可读与 `--json` 双输出；
  成功 → stdout + exit 0，失败 → stderr + 非零 exit（`--json` 时 stderr 为
  `{"error": ...}`），错误路径无崩溃栈泄漏；workspace = cwd，
  central = `~/.dsh/memory`（`--central` 可覆盖）。
- `src/script-cmd.ts` — 测试/工具脚本管理：登记（路径/大小/修改时间/描述，
  存为 `scripts/<name>` 记忆节点）、列出、查看（含文件当前状态）、按扩展名选
  解释器执行（node/python/powershell/bash/cmd）、撤销登记、刷新检测失效文件。
  脚本文件本身不动，登记带 git 历史 + 全文搜索，harness 侧也可读。
- `src/types.ts` / `src/index.ts` — 数据模型与聚合导出。
- 测试：55 个用例全绿（GitBackend 15 + MemoryService 25 + CLI 端到端 15），
  全部真实 git。CLI 测试 spawn 真进程、用临时 cwd 与临时 `--central`，不碰真实 store。

分发（阶段 4）：已 `npm i -g .` 全局安装（`rin` 命令，Node ≥ 24 原生 TS）+
**Node SEA 单文件 `rin.exe`**（`npm run build:sea` 构建，esbuild bundle → SEA blob →
postject 注入，约 89 MB 内嵌 Node 运行时，目标机免 Node——但仍需 git 在 PATH）。
exe 已实测：读写/search --json/remove/script 系列全通，script run 的 stderr 与
退出码透传正常。

环境要求：Node ≥ 24（开发）；运行 exe 免 Node，需 git 在 PATH。

## 目录结构

```
Rin/
├── LICENSE               # GPL-3.0-or-later
├── THIRD-PARTY-NOTICES.md # 内嵌/构建依赖的许可证声明
├── src/            # 源码（cli、memory-service、git-backend、script-cmd、embedded-git…）
├── tests/          # 测试（node --test，62 用例）
├── scripts/        # 构建脚本（build-sea.mjs）与压测（concurrency-stress.ts）
├── docs/           # AGENT-GUIDE.md（接入指南，内嵌进 exe）、rin-interop-test.md（跨 agent 测试任务包）
├── rin-dist/       # 唯一分发物：rin.exe（126MB 单文件，自解压内嵌 MinGit）
├── dist/           # 构建中间产物（自动生成，勿手改）
├── .cache/         # MinGit 缓存（build 用，可放 MinGit-*-64-bit.zip）
└── .dsh-memory/    # 本项目的 workspace 记忆库（独立 git 仓库）
```

## 构建

```sh
npm install
npm test                 # 单测（node --test，真实 git 冒烟）
npm run build:sea        # 构建 rin-dist/rin.exe（SEA 单文件）
```

`build:sea` 的 git 内嵌来源，按优先级：
1. `.cache/` 里的官方 MinGit zip（`MinGit-*-64-bit.zip`，从 Git for Windows 官网下载放入）
2. `RIN_GIT_ROOT` 环境变量指向的 Git for Windows 安装目录
3. PATH 上的 `git` 所在安装根（自动探测）

都不满足时跳过内嵌，生成的 exe 依赖目标机 PATH 上的 git。

## 命令

```sh
npm run typecheck   # tsc --noEmit
npm test            # node --test（真实 git 冒烟）
npm run stress      # 并发压测（pure/mixed）
npm run build:sea   # 构建 rin.exe（SEA 单文件）
rin <command>       # 全局安装后直接使用；开发期也可 node src/cli.ts <command>
```

## 路线

1. ✅ GitBackend 解耦（spawn 构造注入，零框架依赖）
2. ✅ MemoryService 存储逻辑（remember/read/list/search/timeline/branch/checkout/merge/
   archive/remove/unarchive + serializeWrite 写锁 + chain 视图）
3. ✅ `rin` CLI：子命令解析 + 人类可读 / `--json` 双输出，scope 解析（cwd 祖先链 + central）
4. ✅ 分发 a：`npm i -g .` 本地全局安装；✅ Node SEA 单文件（含内嵌 git 自解压）；⬜ 发布 npm registry（改名 rin-cli）
5. ⬜ harness 插件保留现状，CLI 稳定后切 core 去重
6. ⬜ 测试：CLI 端到端冒烟（已基本覆盖，可补 harness 对接用例）

## License

GNU General Public License v3.0 or later — see [LICENSE](./LICENSE).
第三方组件许可见 [THIRD-PARTY-NOTICES](./THIRD-PARTY-NOTICES.md)。

详见 central 记忆 `handoff/rin-standalone-cli`。
