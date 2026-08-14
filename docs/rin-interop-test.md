# rin 跨 Agent 互操作测试任务包

目标：让不同的 agent 软件（Claude Code / Cursor / 其他 AI 工具）在各自环境里调用
`rin` 命令，验证：基本可用、读写互通、JSON 契约、错误处理。

## 前提

- 已全局安装 rin（`rin --version` 应输出 `0.1.0`）
- 测试机有 git（rin 依赖 git 存储）
- Node ≥ 24

## 准备

1. 建测试目录（所有 agent 共用）：
   ```
   D:\Temp\测试用\2026-8-14\          # 场景 A：共享 workspace
   D:\Temp\测试用\2026-8-14\central   # 场景 B：共享 central store
   ```
2. 每个 agent 取一个代号（kebab-case，小写），本包示例：`claude`、`cursor`、`other`。
   所有节点 id 用 `agent-<代号>/...` 前缀，避免互相覆盖。

## 场景 A：共享 workspace（同一 cwd）

所有 agent 在 `D:\Temp\测试用\2026-8-14` 目录下执行命令（cwd 相同 → 同一 `.dsh-memory`）。

### T1 基础（每个 agent 独立完成）

```sh
rin --version                          # 期望：0.1.0，exit 0
rin help                               # 期望：输出 Usage
rin remember agent-<代号>/hello -t "Hello from <代号>" \
  --content "我是 <代号>，验证 rin 互操作（ ´ ▽ ` ）" -m "interop t1"
rin read agent-<代号>/hello            # 期望：读到自己的内容
rin list                               # 期望：列出所有 agent 的节点
```

### T2 互通（等别人完成 T1 后）

```sh
rin read agent-claude/hello            # 读别的 agent 的节点 → 成功即互通
rin search "互操作" --json             # JSON 里应能看到多个 agent 的节点
rin timeline agent-claude/hello        # 看到对方的提交历史
```

### T3 接力（验证多 agent 演进同一节点）

```sh
rin read agent-claude/hello            # 取原文
rin remember agent-claude/hello -t "Hello from claude" \
  --content "（原文）+ <代号> 接力评论：rin 互通正常" -m "<代号> 接力"
rin timeline agent-claude/hello        # 期望：2 条记录，author 时间不同
```

## 场景 B：共享 central（各 agent 不同 cwd）

每个 agent 在**自己的**工作目录（如各自的项目目录）执行，全部显式指向共享 central：

```sh
rin remember agent-<代号>/note -t "<代号> 的 central 笔记" \
  --content "跨目录写入 central store" --scope central --central D:\Temp\测试用\2026-8-14\central
rin read agent-<代号>/note --scope central --central D:\Temp\测试用\2026-8-14\central
rin search "central 笔记" --scope central --central D:\Temp\测试用\2026-8-14\central --json
rin read agent-cursor/note --scope central --central D:\Temp\测试用\2026-8-14\central   # 读别人的
```

## 场景 C：JSON 契约与错误处理（每个 agent 都要过）

```sh
rin read agent-<代号>/hello --json     # 期望：合法 JSON（node -e "JSON.parse(require('fs').readFileSync(0))" 可解析）
rin read 不存在的节点                  # 期望：exit 非 0，stderr 有错误信息
rin read 不存在的节点 --json           # 期望：exit 非 0，stderr 是 {"error": "..."}
rin remember                           # 缺参数 → exit 2（用法错误）
rin branch UPPER                       # 非法分支名 → exit 1，stderr 有提示
rin list --json                        # 期望：合法 JSON 数组
```

## 进阶（可选加分项）

```sh
rin branch agent-<代号>/exp-1          # 建分支
rin branch --current                   # 期望：agent-<代号>/exp-1
rin checkout <主分支名>                 # 主分支名 = rin branch --current 最初的值（master 或 main）
rin archive agent-<代号>/hello         # 归档
rin list                               # 期望：归档节点消失
rin unarchive agent-<代号>/hello       # 恢复
rin remember agent-<代号>/中文节点 -t "中文标题" --content "中文内容测试"   # 中文 id 路径
rin remove agent-<代号>/中文节点        # 清理
```

## 清理（测试完成后）

```sh
rin remove agent-<代号>/hello          # 删自己创建的节点（含接力节点）
rin list                               # 期望：只剩其他 agent 未清理的，最后全部清空
rin scope --central D:\Temp\测试用\2026-8-14\central   # 场景 B 清理前先 list 再逐个 remove
```

## 验收清单

| 项 | 命令 | 通过标准 |
|---|---|---|
| 基础 | `rin --version` / `rin help` | 正常输出，exit 0 |
| 写入 | `rin remember ...` | 返回 saved + 短 hash |
| 读取 | `rin read <id>` | 内容一致（含中文） |
| 互通 | `rin read agent-其他/...` | 读到别的 agent 的节点 |
| 搜索 | `rin search ... --json` | JSON 含多 agent 节点 |
| 演进 | `rin timeline` 接力后 | 多条记录 |
| 契约 | `--json` 输出 | 可被 JSON.parse |
| 错误 | 读不存在节点 | exit ≠ 0 + stderr 信息 |
| 用法错误 | 缺参数 | exit 2 |
| central | `--scope central --central` | 跨目录读写成功 |

全部通过 = 该 agent 与 rin 互通正常。

## 常见坑

- **Node 版本**：rin 要求 Node ≥ 24（bin 直接跑 TS）。Node 22 会报
  `ERR_UNKNOWN_FILE_EXTENSION`；临时绕过可用
  `NODE_OPTIONS=--experimental-strip-types --disable-warning=ExperimentalWarning`，
  但建议直接升级 Node 24+。
- **Windows 保留设备名**：节点 id 的任意段不能是 `con`/`prn`/`aux`/`nul`/`com1..9`/
  `lpt1..9`（带扩展名也算），rin 会拒绝（`memory: invalid id`）。`console`、`common`
  这类正常词不受影响。
- **PowerShell BOM**：PS 管道 / `Out-File -Encoding UTF8` 会给传给 native 程序的
  stdin/文件加 UTF-8 BOM，导致 `rin --json | node JSON.parse` 失败。rin 自身输出无 BOM。
  测试时避免 `2>&1`（触发 CLIXML 包装），解析 JSON 用 BOM-tolerant 方式。
- **并发写同一 store**：rin 有跨进程写锁（temp 目录锁文件，串行化"文件变更+commit"），
  多 agent 并发写同一 store 是安全的；但建议各 agent 仍用独立 id 前缀，便于溯源。
- **PowerShell 中文编码**：不要在 PowerShell 里用 `Set-Content` 写中文文件（会损坏 UTF-8）。
  传中文一律用 `rin --content "..."` 参数或 `write` 类工具。
- **agent 自动补全/引用**：命令带中文时，确保 agent 的 shell 是 UTF-8；若乱码，
  改用 `--content` 从 stdin 管道传入（`echo 内容 | rin remember ...`，注意 echo 编码）。
- **分支名禁大写/下划线/中文**：分支用 `agent-x/exp-1` 这种格式，id 可以用中文。
- **主分支名**：是 git 默认的 `master` 或 `main`，用 `rin branch --current` 动态获取，别硬编码。
- **Git Bash 路径风格**：rin 的 `--central`/工作目录参数只认 Windows 风格路径
  （`D:\Temp\...`）。Git Bash 的 `/d/Temp/...` 会被 Node 按字面量解析到当前盘的
  `\d\Temp\...`（显示 saved 但写到错误位置）。Git Bash 下用 `D:\Temp\...` 或
  `cygpath -w /d/Temp/...` 转换后再传。
- **测试目录别用真实 central**：场景 B 的 `--central` 一定要指向 `D:\Temp\测试用\2026-8-14\central`，
  不要省略（省略会写到真实 `~/.dsh/memory`）。
