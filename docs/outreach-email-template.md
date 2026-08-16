# Rin 对外合作邮件模板（英文）

> 目标：以个人开发者身份，与 AI agent 公司建立联系、寻求集成/合作/测试机会。
> 用法：复制到邮件正文，替换 `[方括号]` 内容；发给每家公司前按"定制提示"微调。
> 署名建议用真实姓名或固定昵称 + GitHub 链接。

---

## 邮件正文（英文版）

**Subject:** Memory layer for AI agents — open source, zero-dependency, single file

Hi [First Name] / [Team name],

I'm [Your Name], an independent developer. I built **Rin**, an open-source
memory system for AI agents (GPL-3.0) — a single 126 MB executable that gives
any agent persistent project memory with git-based storage.

The idea: agent memory should live **with the project, not inside the agent**.
Rin keeps memory in a `.rin` folder next to the code (git-based, versioned,
searchable), so agents can save experience with `rin remember <id>` and read
it back in any later session with `rin list` / `rin read` / `rin search` —
across sessions, across agent software, no re-explaining needed.

Why this might interest you:

- **Zero dependency** — one executable, no Node, no git, no server. Any agent
  that can run a command can use it (it's just a CLI with a stable contract
  and `--json` output).
- **Privacy-safe** — memory is stored locally and isolated from the code repo,
  so it never leaks into a public push.
- **Agent-agnostic** — works with Claude Code, Cursor, or anything else;
  designed for switching agents without losing context (handoff memo mechanism).

Rin is live and tested (70 passing tests). You can try it in minutes:

- GitHub: https://github.com/Muanchen2/rin
- Download: https://github.com/Muanchen2/rin/releases (single-file `rin.exe`)
- An agent self-onboards by running `rin.exe guide`.

I'd love to explore whether Rin could be useful to your users — as an
integration, a reference for external memory backends, or just feedback from
your team. Happy to set up a quick demo or share more technical details.

Thanks for your time,
[Your Name]
[Your GitHub / personal site]

---

## 中文参考译文（自己看懂用，别直接发中文给国际公司）

**主题：给 AI agent 的记忆层 —— 开源、零依赖、单文件**

您好 [名字/团队]：

我是独立开发者 [名字]，做了一个开源记忆系统 **Rin**（GPL-3.0）——
一个 126MB 的单文件可执行程序，给任何 agent 提供基于 git 的持久项目记忆。

核心想法：agent 的记忆应该**跟项目走，而不是困在 agent 内部**。
Rin 把记忆放在代码旁边的 `.rin` 目录里（git 存储、可版本化、可搜索），
agent 用 `rin remember <id>` 保存经验，之后任何会话用
`rin list` / `rin read` / `rin search` 读回——跨会话、跨 agent 软件，不用重新解释背景。

可能对你们有价值的地方：

- **零依赖** —— 一个可执行文件，不需要 Node/git/服务器。任何能执行命令的 agent 都能用
  （稳定 CLI 契约 + `--json` 输出）。
- **隐私安全** —— 记忆本地存储、与代码仓库隔离，不会随公开推送泄漏。
- **与 agent 无关** —— Claude Code、Cursor 或任何工具都能用；
  专为"换 agent 不丢上下文"设计（含交接单机制）。

Rin 已上线并有 70 个通过的测试，几分钟就能试用：
- GitHub: https://github.com/Muanchen2/rin
- 下载: https://github.com/Muanchen2/rin/releases（单文件 rin.exe）
- agent 运行 `rin.exe guide` 即可自学使用

期待探讨 Rin 对你们用户的价值——集成、外部记忆后端参考，或团队反馈都可以。
愿意随时安排快速演示或提供更多技术细节。

此致
[名字]
[GitHub / 个人主页]

---

## 定制提示（发每家之前微调）

| 公司/产品 | 强调角度 |
|---|---|
| **Anthropic (Claude Code)** | 跨会话接续、换 agent 无痛；记忆不绑定厂商 |
| **Cursor** | 项目级记忆跟随代码走，多开发者/多 agent 共享同一记忆池 |
| **Cognition (Devin)** | 长时间任务的持久上下文；handoff 交接单机制 |
| **Codeium / Windsurf** | 零依赖单文件、隐私隔离（适合企业顾虑） |
| **OpenAI (Codex)** | 记忆层与模型无关；`--json` 契约好集成 |

## 发送注意事项

1. **找对人**：先上官网找 Contact / BD / 开源贡献 / security 邮箱，或团队成员的
   LinkedIn/公开邮件；找不到就用公司通用 contact（注明 To: Agent team）。
2. **别群发轰炸**：每家单独发、角度不同；同一家只发一次，2 周没回可礼貌跟进一次。
3. **别在正文塞太多链接**：GitHub + Release 两个就够，其他放签名。
4. **GPL-3.0 提前说清**：免费开源；如果对方想闭源集成，提前留一句"授权可谈"的余地
   （但别写进正文，口头/后续再说）。
