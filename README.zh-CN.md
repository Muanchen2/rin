<div align="center">

<img src="assets/rin-logo.png" alt="Rin" width="128" />

# Rin

**给 AI Agent 的记忆系统。** 一个 126MB 的单文件 `rin.exe`，让任何 AI ——
Claude Code、Cursor 或任何其他工具 —— 都能在项目里读写持久记忆。
新会话不用重新解释背景，直接从上次离开的地方继续。

[**English**](README.md) · [**简体中文**](README.zh-CN.md)

---

![License](https://img.shields.io/badge/license-GPL--3.0--or--later-blue.svg)
![Version](https://img.shields.io/badge/version-v0.1-green.svg)
![Platform](https://img.shields.io/badge/platform-Windows-lightgrey.svg)
![Tests](https://img.shields.io/badge/tests-89%20passing-brightgreen.svg)

**零依赖单文件** · **git 存储** · **与 agent 软件无关**

</div>

---

## ✨ 亮点

| | |
|---|---|
| 🧠 **持久记忆** | `rin remember` 一条命令沉淀项目经验，下个会话直接 `rin list` / `rin read` / `rin search` 接上，不用重新解释背景。 |
| 🔄 **换 agent 无痛接续** | 记忆在独立存储层，不绑定任何 agent 软件。额度用完或换工具？新 agent 跑 `rin status` + `rin read handoff/xxx` 就能无缝接手（交接单机制专为此设计）。 |
| 🤝 **多 agent 共享** | 同项目的所有 AI 用同一个记忆池，不重复劳动。 |
| 🔒 **隐私隔离** | 记忆库与代码仓库强制隔离，推代码到 GitHub 也不会带出记忆。 |
| 📦 **零依赖** | 单文件自带 Node 运行时与 git，拷走即用；新会话 AI 跑 `rin guide` 自学习。 |
| 🧰 **脚本库** | 测试/工具脚本有独立 git 仓库（`<项目>/.rin-scripts/`）：登记即升格出临时区，`run` 用库内副本零写入执行，`verify` 留下可审计的 `{时间, 退出码, HEAD}` 痕迹。 |
| 🪓 **内置代码管理** | 附带完整 git（`rin git ...`），需要时也能管代码版本。 |

记忆节点存储格式与 harness 的 memory 集成保持兼容（仍可读旧的 `.dsh-memory` 库）。
Rin v2 把每个项目的库定为 `<项目>/.rin`——规范假设单层；祖先链读取只是只读便利，
central 全局库是显式逃生舱。

## 🚀 快速开始

### 推荐用法 — 把 exe 路径直接交给 AI agent

Rin 是给 agent 用的，不是给人敲命令的。**把 `rin.exe` 的路径复制进 agent 的提示词**
（Claude Code、Cursor 或任何能执行命令的 agent），agent 自己会读 exe 的内容：

> 你的记忆工具在 `D:\path\to\rin.exe`。用它跨会话保存和读取项目记忆：
> 先运行 `rin.exe guide` 学习命令，然后用 `rin.exe remember <id> -t <标题> --content <内容>`
> 保存学到的经验，以后的会话用 `rin.exe list` / `rin.exe read <id>` 接续。

agent 会先跑 `rin.exe guide`（内嵌手册）自学上手，然后自己用
`rin remember` / `rin list` / `rin read` / `rin search` —— 不需要手动配置，
新会话也不用重新交代背景。

> **小贴士：** 把 `rin.exe` 放到固定位置（如 `C:\Tools\rin.exe`），
> 然后在 agent 的项目指令（`AGENTS.md`）里引用这个固定路径，
> 这样每个 agent 会话都用同一个记忆池。

### 方式 A — 下载单文件 exe

1. 从 [最新 Release](https://github.com/Muanchen2/rin/releases) 下载 **`rin.exe`**。
2. 放到固定位置，把路径交给 agent（见上方）。想自己验证：
   `rin.exe --version` → `rin.exe guide`。

### 方式 B — 源码构建（Node ≥ 24）

```sh
npm install
npm run build:sea        # 构建 rin-dist/rin.exe（SEA 单文件）
rin <command>            # 或：node src/cli.ts <command>
```

## 📖 命令参考

| 命令 | 用途 |
|---|---|
| `rin remember <id> -t <标题> --content <内容> [--related id1,id2]` | 保存记忆节点，可连记忆之网关联边 |
| `rin read <id>` / `rin list` / `rin search <关键词>` | 读取记忆（`read` 渲染「关联」小节；支持 `--json`） |
| `rin timeline <id>` / `rin log` | 单节点历史 / 整个存储的日志 |
| `rin diff <id> <revA> <revB>` / `rin revert <id> --to <rev>` | 查看 / 回滚修订 |
| `rin branch` / `rin checkout` / `rin merge` / `rin archive` / `rin remove` | 存储管理 |
| `rin init` | 一步初始化记忆 + 代码仓库 + 隐私隔离 + `AGENTS.md` |
| `rin status` | 开工体检：记忆总览、未完成交接单、脚本库健康、临时区点名 |
| `rin git ...` | 透传到内嵌 git，管理代码版本 |
| `rin script add/list/show/run/verify/rm/refresh` | 项目脚本库（`.rin-scripts/`）：登记即升格；`run` 零写入；`verify` 留痕 |
| `rin guide` / `rin help` / `rin --version` | 手册 / 用法 / 版本 |

输出契约：成功 → 数据走 stdout、exit 0；失败 → 错误走 stderr、非零 exit（`--json`
模式输出 `{"error": ...}`）。错误路径无崩溃栈泄漏。

## 🏗️ 目录结构

```
Rin/
├── LICENSE                 # GPL-3.0-or-later
├── THIRD-PARTY-NOTICES.md  # 内嵌/构建依赖的许可证声明
├── src/                    # 源码（cli、memory-service、script-store、git-backend…）
├── tests/                  # node --test 测试套件（89 通过）
├── scripts/                # 构建脚本 + 并发压测
├── docs/                   # AGENT-GUIDE.md（内嵌进 exe）+ 互操作测试任务包
├── rin-dist/               # 唯一分发物：rin.exe（126MB 单文件）
├── dist/                   # 构建中间产物（自动生成，勿手改）
├── .cache/                 # MinGit 构建缓存（放入 MinGit-*-64-bit.zip）
└── .dsh-memory/            # 本项目 workspace 记忆库（独立 git 仓库）
```

## 🔧 构建

```sh
npm install
npm test              # 单测（真实 git 冒烟）
npm run build:sea     # 构建 rin-dist/rin.exe
```

`build:sea` 的内嵌 git 来源按优先级：
1. `.cache/` 里的官方 MinGit zip（`MinGit-*-64-bit.zip`，从 Git for Windows 官网下载放入）
2. `RIN_GIT_ROOT` 环境变量指向的 Git for Windows 安装目录
3. PATH 上的 `git` 所在安装根（自动探测）

都不满足时跳过内嵌，生成的 exe 依赖目标机 PATH 上的 git。

## 🧪 测试与路线

- 89 个用例全绿：GitBackend、MemoryService、ScriptStore、CLI 端到端，全部真实 git。
- 路线：✅ GitBackend 解耦 · ✅ MemoryService 核心 · ✅ rin CLI ·
  ✅ SEA 单文件分发 · ✅ v2 规范层（记忆之网、查重提示、脚本仓库、开工体检）·
  ⬜ npm 发布（改名 rin-cli）。

## 📄 许可证

GNU General Public License **v3.0 or later** —— 见 [LICENSE](./LICENSE)。
第三方组件许可（内嵌 Node.js、MinGit、构建依赖）见 [THIRD-PARTY-NOTICES](./THIRD-PARTY-NOTICES.md)。
