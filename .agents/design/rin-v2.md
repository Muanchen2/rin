---
anchors:
  - src/cli.ts
  - src/cli-types.ts
  - src/script-cmd.ts
  - src/memory-service.ts
  - src/types.ts
  - docs/AGENT-GUIDE.md
---

# Rin v2 施工图纸：规范性机制移植 + 独立脚本仓库

## 一、目标背景

Rin v1 已交付存储核心（70 测试、GPL 开源）。定位是**跨闭源 agent 软件的桥**：记忆与方法跟项目走，agent 随便换班。

调研结论（详见 workspace 记忆 `rin-v2/harness-gap-survey`）：harness 的智能注入（每轮目录注入/probe 召回/turn-end 判定）依赖宿主 loop 内部通道，闭源 agent 不暴露；可动表面只有三个——**指令文件（静态）、工具输出流（每次 CLI 调用）、部分 hooks**。因此 v2 的主线是把 harness 的**规范性机制**移植到前两个表面上，全部零 LLM：

1. 记忆层补丁：写入查重提示 + 记忆之网（关联边）
2. 新建独立脚本仓库：skill 层与测试脚本层聚合，登记即升格
3. `status` 升级为开工体检；guide/init 规范文本对齐单层假设

**关键决策及理由**（执行中不得无声偏离）：

| 决策 | 理由 |
|---|---|
| 规范假设单层（`<项目>/.rin`） | 各家全局配置不同、父子穿透不可靠；chain 只保留只读便利能力，central 是显式手动逃生舱 |
| 脚本独立 git 仓库 | 散文与可执行物分家：内容级版本、与代码仓隔离、未来可独立同步 |
| 登记即升格，不登记即临时 | 一个动作定义类别，全系统主纪律只有两条（经验进 memory 查重写；工具值得留必须登记） |
| 注释头自描述（非 `---` frontmatter） | `---` 对 py/ts/sh 是语法错误；用各语言注释语法写字段，一个工具一个工件，文档不漂移 |
| `run` 与 `verify` 分离 | 开发迭代刷历史不可接受；验收动作才留痕 `{exit, 时间, HEAD}` 建信任链 |
| 记忆之网沿用纯文本约定「相关记忆: id1, id2」 | 与 harness 库格式互通是硬要求（全角冒号也认），不自创结构 |
| 目录名 `.rin-scripts/` | 配套 `.rin/`；开源产品不挂 dsh 内部品牌 |

**不变量与已知边界**：
- 存储格式与 harness 互通（节点 md 布局、id 语法、分支命名）不许破坏。
- 输出契约不变：成功 stdout + exit 0；失败 stderr + 非零；`--json` 输出 `{"error": ...}`。
- 全程不引入任何 LLM/网络依赖。
- 明确不做（本期）：npm 发布改名、sync/push 远端、hooks 层、写侧 LLM 判定、GEMINI.md 适配。

## 二、现状约束

- `src/script-cmd.ts`：指针式登记（绝对路径/大小/mtime），按扩展名选解释器，无 staleness 比对、无留痕——本图整体重写为仓库版。
- `src/cli.ts`：`status` 已有 pickup 候选（已完成交接单排除，15a408f）；`remember` 无查重提示、无关联处理；`search` 默认链式+central（保留不动）；`init` 写 AGENTS.md。
- `src/memory-service.ts`：`GitBackend` 可复用于第二个仓库；`serializeWrite` 模块级队列已有；`pickStoreDir` 优先 `.rin`。
- `docs/AGENT-GUIDE.md` 构建时内嵌 exe——改动后必须重新 `npm run build:sea` 才生效。
- 根目录 `rin.exe` 是旧构建副本（89MB，与 rin-dist 哈希不一致），先删防误测。
- 本仓 `.dsh-memory` 是活数据，禁入施工范围。

## 三、分步方案

### Step 0 清理
删除根目录 `rin.exe` 旧副本。

### Step 1 记忆之网 + 查重提示（src/types.ts、memory-service.ts、cli.ts）
1. 解析器：正则 `/相关记忆[:：]\s*([^\n]+)/` 提取正文末行关联 id 列表（trim、去重）。
2. `remember --related id1,id2`：合并进末尾该行（已有关联则追加并去重）；逐个校验目标存在性，悬空项在输出 hint 区警告（仍 exit 0）。
3. 每次 remember 成功后输出 hint 区：同目录既有 id 列表（不含自身）+ 分叉警告（既有 id 仅在 `-` 与 `/` 段界上不同时提示合并到规范 id）。
4. `read` 追加「关联」小节：正向一跳，列邻居 id+标题；邻居缺失标注（缺失）。
5. 测试：含全角冒号解析、悬空警告、无关联节点的输出不变。

### Step 2 脚本仓库核心（重写 script-cmd.ts，新增 script-store.ts）
1. 存放：`<项目>/.rin-scripts/`，首次 `add` 时 `git init`（复用 GitBackend + serializeWrite）；项目 `.gitignore` 若缺则补 `.rin-scripts/` 条目提示由 init 完成。
2. 布局：扁平 `<名>.<扩展名>`，**id 即文件名去扩展名**（不设名称字段，杜绝名实不符）。
3. 头部字段语法：前 30 行内、注释前缀（`#` `//` `--`）+ 字段（`目的|用法|期望|覆盖` + 全半角冒号）；遇到首个非注释非空非 shebang 行即停。`覆盖` 可选，其余必填校验见下。
4. `script add <路径> [--id x]`：校验 `目的` 非空（缺失则 exit 2 并回显模板）；拷贝内容入库并提交（新名为 add，重名为 update 提交）；来源在 `.tmp` 时提示"源件仍在临时区"。记录相对路径仅作来源备注，运行一律用库内副本。
5. `script list`：从头部建目录（id / 目的首句 / 最近验证时间），支持 `--json`。
6. `script show <id>`：渲染解析后的头 + 最近 3 条验证记录 + 库内脏改标记。
7. `script run <id> [args]`：从库内路径执行，stdio inherit、exit code 透传，**零写入**。
8. `script verify <id> [args]`：run 后把 `{time, exitCode, head}` 追加进 `.rin-scripts/.verify/<id>.jsonl` 并提交；非零 exit 也记（这正是目的）。
9. `script rm <id>`：删文件+验证日志并提交（历史可回溯）。
10. `script refresh`：改为库健康检查——头部解析错误、未提交脏改清单。
11. 解释器表：`.ts/.js/.mjs/.cjs→node`；`.py→python`（非 Windows 回退 `python3`）；`.ps1→pwsh`（无则 `powershell`）；`.sh→bash`；`.bat/.cmd→cmd`。

### Step 3 status 开工体检扩展（cli.ts）
新增两节（确定性、每次如实报全量，CLI 是拉取模型无需增量去重）：
- 「脚本」：登记 N 个（M 个库内脏改 / K 个从未 verify）。
- 「临时区」：`.tmp/` 下脚本扩展名的散文件点名（不在库内的）。
空态整节静默。

### Step 4 规范文本（docs/AGENT-GUIDE.md、init 模板）
1. guide 更新：单层声明（chain 只是只读便利、central 手动逃生舱）；两条主纪律；脚本两类生命周期 + 注释头模板 + verify 语义；记忆之网一句话约定；handoff 五段结构模板；design/* 图纸格式一段带过。
2. init 生成的 AGENTS.md 保持极简索引（两条硬规则 + 「详情跑 rin guide」），细则全在 guide。

### Step 5 收尾
README 命令表与目录结构更新（`.rin-scripts/`）；`npm test` + `npm run typecheck` 全绿；`npm run build:sea` 重建 exe（内嵌新 guide）。

## 四、验收标准

记忆层：
- [ ] `remember --related` 合并不重复；悬空 id 出警告且 exit 0；同目录 hint 与分叉警告按条件出现
- [ ] `read` 渲染关联小节（全角冒号兼容）；无关联节点输出与 v1 完全一致
脚本层：
- [ ] `add` 缺 `目的` 报 usage 错误并显示模板；拷贝入库成独立 git 仓；同名重 add 产生 update 提交
- [ ] `list`/`show` 从头部解析正确（CJK 字段、各注释前缀）
- [ ] `run` 从库内执行、退出码透传、不产生任何提交
- [ ] `verify` 成功与失败都落 `{time, exitCode, head}` 记录并提交；`show` 能看到
- [ ] 代码仓工作树不被脚本操作污染；`.gitignore` 正确
status/guide：
- [ ] 新两节出现且空态静默；guide 新章节经重建 exe 后 `rin.exe guide` 可见
整体：
- [ ] 原 70 测试全绿 + 新增测试覆盖上述各项；typecheck 通过；输出契约（stdout/stderr/exit/`--json`）全程保持

## 五、禁改区

- `src/git-backend.ts` 公开 API 形状（只复用不改造）
- 存储格式契约：节点 md 布局、id 语法、分支命名规则（harness 互通）
- 输出契约与既有命令名（remember/read/list/search/timeline/diff/revert/branch/checkout/merge/archive/unarchive/remove/init/status/git/guide）——只做增量，不改语义
- `src/cli.ts` 第一行 shebang 必须保持在文件首行
- harness 检出目录（`D:\Software\Utilities\龙虾\deepseek_harness\deepseek-harness-master`）只读，禁止任何写入
- 本项目 `.dsh-memory/`（活数据）

## 六、执行者须知

- 启动语：「按 .agents/design/rin-v2.md 开工」。动手前先 memory read `handoff/rin-v2-direction`与本图纸全文，逐步对照第三节顺序执行，每步完成勾验第四节对应条目后再进下一步。
- harness 源码仅供参照（packages/memory/tool-memory 的查重文案、memory-accumulate/src/index.ts L219 网边措辞、memory-context/src/index.ts L449 关联渲染），抄语义不抄依赖。
- 参照实现时的判定文案保持中文原文措辞（「相关记忆」「关联」等标记字符串是格式契约，不许翻译或改写）。
- 本机 Windows + pwsh 7 标准；测试脚本放 `.tmp/`，除非真值得长期保留才登记。
- 提交信息沿仓库现有风格（feat:/fix:/docs:/test: 前缀），每步通过其验收条目即提交一次；本图纸本身可在 Step 0 一并入库。
- 施工中若现实与本图冲突（API 形状、格式约束对不上），停下报告，不要在禁改区内自行变通。
