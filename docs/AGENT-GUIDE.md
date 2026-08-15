# Rin — Agent 记忆系统接入指南

**Rin 是给 AI Agent 的记忆系统**，不是代码版本控制工具。它的核心价值是：你在项目里
沉淀的经验（`rin remember`），下一个会话、其他 agent 都能直接读到——不用重新解释背景、
不用重复踩坑。**记忆不绑定任何 agent 软件**：这个 agent 额度用完或想换工具，开另一个
agent 读 `rin status` + `rin read handoff/xxx` 就能无缝接续。任何 agent（Claude Code /
Cursor / 其他 AI 工具）都能用 `rin` 命令读写记忆，记忆跨会话、跨 agent 共享。本指南由
`rin guide` 输出——新会话的 AI 先运行它，即可了解全部规则。

> 提示：rin 也附带完整的 git 能力（`rin git ...`），但那只是"顺手能用"的附加功能。
> **请优先使用记忆功能**：项目进度、决策、结论、坑，都要记进 rin。

## 快速开始

```sh
rin --version            # 确认可用（输出 0.1.0）
rin guide                # 本指南
rin help                 # 命令速览
```

记忆按**当前工作目录（cwd）**定位：在哪个项目目录运行 `rin`，读写的就是哪个项目的
记忆。首次使用自动创建该项目的记忆库（`.dsh-memory`）。

## 记忆分层

| 层级 | 位置 | 放什么 | 谁写 |
|---|---|---|---|
| workspace | `<项目>/.dsh-memory` | 项目专属：进度、决策、坑、结论 | 该项目的 agent |
| central | `~/.dsh/memory` | 跨项目通用：工具路径、环境约定、命名规范 | 谁发现通用知识谁写（先查重） |

- 任何会话**自动看到**：cwd 祖先链上的所有 workspace 记忆 + central 记忆
- **central 要谨慎**：只写对多个项目都有用的知识；写入前先 `rin search` 查重，
  同主题用同一 id 更新，不要散成多条互相矛盾的记忆

## 命令速览

```
remember <id> [-t 标题] [-m 消息] [--content 内容|stdin]   写一条记忆
read <id>                        读记忆 + 时间线
list [--prefix <p>]              列出记忆 id
search <查询>                    全文搜索（默认搜祖先链 + central）
timeline <id>                    记忆的变更历史
branch <名> | branch --current   分支（并行探索方案）
checkout <名> / branches / merge 分支操作
archive <id> / unarchive <id>    归档 / 恢复（列表隐藏）
remove <id>                      永久删除
log / diff <id>                  提交历史 / 单条记忆 diff
init                             初始化当前项目记忆库
scope                            查看当前记忆链
script add|list|show|run|rm|refresh   测试脚本登记与管理
guide                            本指南
```

所有命令支持 `--json`（机器可读结构化输出）。

## 记忆 id 命名约定（重要）

- **kebab-case**：小写字母、数字、连字符；用 `/` 分层，如 `env/git-tool-path`
- **禁止**：大写、下划线、空格、中文（用于 id 段）；中文只放标题和内容
- 层级表达语义：`bugfix/`、`feature/`、`design/`、`env/`、`handoff/`、`rin/`
- **handoff/**：任务没做完时写交接单（结构：目标/进度/下一步/遗留坑/相关文件），
  新会话第一轮就能看到并衔接

## 内容格式

记忆内容是 markdown 正文（标题存 id 或 -t 参数，正文第一行 `# 标题` 可选）。
内容要**事实性、简洁**：发生了什么、结论、当前状态。可复用方法存 skills，经验存记忆。

## 与并发

多个 agent 同时写同一项目记忆是**安全**的（rin 有跨进程写锁）。
仍建议：每个 agent 用自己的 id 前缀（如 `agent-xxx/`），便于溯源。

## 测试脚本管理

项目里散落的测试/工具脚本，用 `rin script` 登记，多会话可复用：

```sh
rin script add scripts/xxx.mjs -t "标题" -d "用途描述"
rin scripts                  # 列出
rin script show <名>         # 详情 + 文件状态
rin script run <名> -- 参数   # 执行（按扩展名选解释器）
rin script rm <名>           # 撤销登记
rin script refresh           # 检查登记的脚本文件是否还在
```

## 项目代码的版本控制（rin git，附带能力）

rin.exe 内嵌了完整 git——**如果项目需要代码版本管理，也可以用它**，参数原样透传：

```sh
rin git init / add / commit -m "…" / status / log / branch / checkout …
rin git --version            # 查看内置 git 版本
```

这是**附加功能**：优先保证记忆（`rin remember`），代码版本控制仅在项目需要时使用。
任何机器（免安装 Node 和 git）都能用 rin.exe 同时管理记忆和代码。

**隐私隔离（强制）**：记忆库 `.dsh-memory/` 与代码仓库严格隔离——
- `rin git add` 会自动在代码仓库 `.gitignore` 写入 `.dsh-memory/`，记忆永不进入代码版本控制
- `rin git push` 前检查：若记忆文件已被代码仓库跟踪，**直接拒绝推送**并提示清理
- 因此把代码推到 GitHub 等公开远端时，记忆内容**不可能**被带上去

## 输出契约

- 成功：数据输出到 stdout，退出码 0
- 失败：错误输出到 stderr，退出码非 0（用法错误 2，运行失败 1）
- `--json`：stdout 是结构化 JSON；失败时 stderr 是 `{"error": "..."}`

## 常见示例

```sh
# 记录一条项目经验
rin remember bugfix/enoent -t "修复 ENOENT" -m "原因与解法" --content "mkdir 前先确保父目录存在"

# 新会话接续：先看项目有什么
rin list
rin read handoff/上轮任务    # 读交接单

# 找以前解决过的类似问题
rin search "权限" --json

# 给全局写通用知识（谨慎，先查重）
rin search "git 路径"
rin remember --scope central env/git-tool-path -t "Git 路径" --content "D:\...\git.exe"
```

## 给新会话的推荐开场

1. 运行 `rin guide`（即本指南）了解规则
2. 运行 **`rin status`**——项目记忆总览：记忆数、最近动态、**未完成交接单**、建议
3. 读相关记忆（`rin read <id>`）和交接单（`rin read handoff/xxx`）
4. 开始工作；有结论及时 `rin remember` 沉淀

> 每次会话开始先 `rin status`，就像 git 项目先 `git status` 一样——它是进入记忆工作流
> 的入口，即使没有 harness 等前端，agent 也能借此看到项目记忆全貌。
