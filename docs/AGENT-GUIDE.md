# Rin — Agent 记忆系统接入指南

**Rin 是给 AI Agent 的记忆系统**，不是代码版本控制工具。它的核心价值是：你在项目里
沉淀的经验（`rin remember`），下一个会话、其他 agent 都能直接读到——不用重新解释背景、
不用重复踩坑。**记忆不绑定任何 agent 软件**：这个 agent 额度用完或想换工具，开另一个
agent 读 `rin status` + `rin read handoff/xxx` 就能无缝接续。任何 agent（Claude Code /
Cursor / 其他 AI 工具）都能用 `rin` 命令读写记忆，记忆跨会话、跨 agent 共享。本指南由
`rin guide` 输出——新会话的 AI 先运行它，即可了解全部规则。

> 提示：rin 也附带完整的 git 能力（`rin git ...`），但那只是"顺手能用"的附加功能。
> **请优先使用记忆功能**：项目进度、决策、结论、坑，都要记进 rin。

## 两条主纪律（全系统只有这两条）

1. **经验进 memory，写入前查重**：项目进展、决策、结论、踩过的坑 → `rin remember`。
   写入前先 `rin search <关键词>` 查重——同主题用**相同 id 更新**（保留演进历史），
   不要散成多条互相矛盾的记忆。
2. **工具值得留必须登记**：测试/工具脚本是「登记即升格，不登记即临时」——
   放在 `.tmp/` 的脚本随时可删；值得长期保留的，`rin script add <路径>` 登记进
   `.rin-scripts/` 库，从此多会话复用、可验证、有版本历史。

## 快速开始

```sh
rin --version            # 确认可用
rin guide                # 本指南
rin help                 # 命令速览
```

记忆按**当前工作目录（cwd）**定位：在哪个项目目录运行 `rin`，读写的就是哪个项目的
记忆。首次使用自动创建该项目的记忆库（`<项目>/.rin`）。

## 记忆分层

| 层级 | 位置 | 放什么 | 谁写 |
|---|---|---|---|
| workspace | `<项目>/.rin` | 项目专属：进度、决策、坑、结论 | 该项目的 agent |
| central | `~/.rin/memory` | 跨项目通用：工具路径、环境约定 | 谁发现通用知识谁写（先查重） |

- **规范假设单层**：所有读写只针对当前项目自己的 `.rin`，不依赖父目录链。
- cwd 祖先链上的记忆库只是**只读便利**（`search` 默认带出、链式读兜底），不保证存在；
  需要**显式手动**用 `--scope central` 才写全局库——那是逃生舱，不是常规路径。
- central 要谨慎：只写对多个项目都有用的知识；写入前先 `rin search` 查重，
  同主题用同一 id 更新，不要散成多条互相矛盾的记忆。

## 命令速览

```
remember <id> [-t 标题] [--content 内容|stdin] [--related id1,id2]   写一条记忆（可连关联边）
read <id>                        读记忆 + 时间线 + 关联小节
list [--prefix <p>]              列出记忆 id
search <查询>                    全文搜索（默认搜祖先链 + central）
timeline <id>                    记忆的变更历史
branch <名> | branch --current   分支（并行探索方案）
checkout <名> / branches / merge 分支操作
archive <id> / unarchive <id>    归档 / 恢复（列表隐藏）
remove <id>                      永久删除
log / diff <id>                  提交历史 / 单条记忆 diff
revert <id> --to <版本>          回滚到历史版本
init                             初始化当前项目记忆库（默认附建代码 git 仓）
status                           开工体检：记忆总览 + 脚本健康 + 临时区点名
script add|list|show|run|verify|rm|refresh   脚本库管理
guide                            本指南
```

所有命令支持 `--json`（机器可读结构化输出）。

## 记忆 id 命名约定（重要）

- **kebab-case**：小写字母、数字、连字符；用 `/` 分层，如 `env/git-tool-path`
- **禁止**：大写、下划线、空格、中文（用于 id 段）；中文只放标题和内容
- 层级表达语义：`bugfix/`、`feature/`、`design/`、`env/`、`handoff/`
- **handoff/**：任务没做完时写交接单（五段结构见下），新会话第一轮就能看到并衔接

## 内容格式与记忆之网

记忆内容是 markdown 正文（标题存 `-t` 参数或正文首行 `# 标题`）。
内容要**事实性、简洁**：发生了什么、结论、当前状态。可复用方法存 skills，经验存记忆。

**记忆之网**：写记忆时把相关的 1~3 条用 `--related id1,id2` 连上（正文末尾会形成
一行 `相关记忆: <id>, <id>`，半角/全角冒号均可），`rin read` 会渲染「关联」小节；
没有强关联就不加。悬空的关联 id 允许存在（邻居可以后补），读取时标注（缺失）。

**handoff 交接单五段结构模板**：

```
目标: 这次要完成什么
进度: 已完成哪些步骤、当前卡在哪
下一步: 接手后第一步做什么
遗留坑: 已知的坑、失败过的尝试
相关文件: 关键文件路径清单
```

## 脚本仓库（.rin-scripts/）

脚本是独立于代码仓的**第二个 git 仓库**（`<项目>/.rin-scripts/`）——散文进 memory、
可执行物进这里。两类生命周期：

- **临时**：直接放 `.tmp/`，用完即删；`rin status` 会点名未登记的散落脚本
- **已登记**：`rin script add <路径>` 拷贝入库并提交——登记即升格，原件此后可删，
  运行一律用库内副本

**注释头自描述**（写在文件头 30 行内，注释前缀 `#` `//` `--` 均可，冒号全半角均可，
遇到首个非注释代码行停止解析）：

```sh
# 目的: 一句话说明这个脚本是干什么的        ← 必填，缺失拒绝登记
# 用法: 调用方式与参数说明                  ← 必填
# 期望: 怎样算跑通（verify 的判定依据）      ← 必填
# 覆盖: （可选）已验证过的场景或范围
```

```sh
rin script add tools/check.mjs [--id 自定义名]   # 登记（id = 文件名去扩展名）
rin scripts                                      # 目录：id / 目的首句 / 最近验证时间
rin script show check                            # 头部 + 最近 3 条验证 + 脏改标记
rin script run check -- 参数                     # 从库内执行，零写入，退出码透传
rin script verify check                          # run + 留痕 {时间, 退出码, HEAD} 并提交
                                                 #（非零也记录——验收动作才留痕，开发迭代不留）
rin script rm check                              # 删文件+验证日志并提交（历史可回溯）
rin script refresh                               # 库健康检查：头部错误 + 未提交脏改
```

## 设计图纸（复杂任务的开工方式）

复杂任务先由高推理模型产出**施工图纸**再动手：有代码仓放 `<仓>/.agents/design/`，
无仓工作区用 `.dsh-design/`。图纸六段格式：目标背景｜现状约束｜分步方案｜验收标准｜
禁改区｜执行者须知，头部 `anchors:` 段列出覆盖的源码路径。启动语「按图纸开工」，
执行者先读全文、逐条对照验收标准、禁改区绝对不动。

## 项目代码的版本控制（rin git，附带能力）

rin.exe 内嵌了完整 git——如果项目需要代码版本管理，也可以用它，参数原样透传：

```sh
rin git init / add / commit -m "…" / status / log / branch / checkout …
rin git -C <目录> <命令>                       # 在指定目录跑 git（如脚本库本身）
rin git --version                              # 查看内置 git 版本
```

这是**附加功能**：优先保证记忆（`rin remember`），代码版本控制仅在项目需要时使用。
任何机器（免安装 Node 和 git）都能用 rin.exe 同时管理记忆和代码。

**隔离（强制）**：记忆库 `.rin/`、脚本库 `.rin-scripts/` 与代码仓库严格隔离——
- `rin git add` / `rin init` 自动在代码仓 `.gitignore` 补 `.rin/`、`.rin-scripts/` 条目
- `rin git push` 前检查：若记忆文件已被代码仓库跟踪，**直接拒绝推送**并提示清理
- 因此把代码推到 GitHub 等公开远端时，记忆内容不可能被带上去

## 与并发

多个 agent 同时写同一项目记忆是**安全**的（rin 有跨进程写锁）。
仍建议：每个 agent 用自己的 id 前缀（如 `agent-xxx/`），便于溯源。

## 输出契约

- 成功：数据输出到 stdout，退出码 0
- 失败：错误输出到 stderr，退出码非 0（用法错误 2，运行失败 1）
- `--json`：stdout 是结构化 JSON；失败时 stderr 是 `{"error": "..."}`
- `remember` 成功输出可能附带提示区（同目录已有记忆 / `-`与`/`拼写分叉警告 /
  悬空关联警告）——这是查重信号，请优先合并而不是新建

## 常见示例

```sh
# 记录一条项目经验
rin remember bugfix/enoent -t "修复 ENOENT" --content "mkdir 前先确保父目录存在"

# 记录时连接相关记忆
rin remember bugfix/enoent-lock -t "ENOENT 变体" --content "…" --related bugfix/enoent

# 新会话接续：先看项目有什么
rin status
rin read handoff/上轮任务

# 找以前解决过的类似问题
rin search "权限" --json

# 给全局写通用知识（谨慎逃生舱，先查重）
rin remember --scope central env/git-tool-path -t "Git 路径" --content "D:\...\git.exe"
```

## 给新会话的推荐开场

1. 运行 `rin guide`（即本指南）了解规则
2. 运行 **`rin status`**——开工体检：记忆数、最近动态、未完成交接单、
   脚本库健康（脏改/从未验证）、临时区未登记脚本
3. 读相关记忆和交接单（`rin read handoff/xxx`）
4. 开始工作；有结论及时 `rin remember` 沉淀，顺手 `--related` 连成网

> 每次会话开始先 `rin status`，就像 git 项目先 `git status` 一样——它是进入记忆工作流
> 的入口，即使没有 harness 等前端，agent 也能借此看到项目记忆全貌。
