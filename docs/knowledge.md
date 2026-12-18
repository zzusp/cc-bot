# Knowledge in a CC Bot instance

The instance data directory contains three independent sources:

| Path under `knowledge/` | Canonical records |
| --- | --- |
| `memory/categories/<topic>/entries/` | Shared Markdown entries, one durable topic per file |
| `contacts/people/` | Private Markdown profiles, one stable person ID per file |
| `skillset/skills/` | Native SDK skills, one `<slug>/SKILL.md` per skill |

Start from empty directories. No files or data from another bot are required. The source Markdown file is authoritative. A memory starts with one short lookup description and no separate title:

```md
> A brief description naming the topic and when to use this record.

Summary: The complete lasting conclusion or preference.

**Why:** The source-supported reason, or note that no reason was given.

**How to apply:** When to use the conclusion, what to do and what limits apply.

**Clues:** Optional links or identifiers for checking the source.
```

For memory, the blockquote is a separately written one- or two-sentence index description, not a copy or truncation of Summary. The console shows only the actual index description as memory row text and opens the description once above the body, which starts at Summary. Internal category indexes support retrieval but are not displayed as filters. Contact profiles keep their own title and description format.

When sender identity, forms of address or responsibility matter, Router uses the private index and reads the relevant profile. Use verified actor IDs and source evidence to distinguish people with the same display name. Correct the same file when a known person's details change rather than adding a second file. Keep verified identity, roles and preferences in a profile; team-wide conventions belong in memory, and temporary assignments in the task ledger. The Router can use the matching facts in a response; the private profile body is not a message attachment.

`openKnowledge(dataDir)` creates the directories and derives the two `index.md` files from the record headers. Read the applicable index with native Read/Grep, then open only relevant records. Use native Write/Edit for authorized profile maintenance. Shared lessons go through Knowledge. Startup and normal maintenance also call `refreshIndexes()`. Do not edit a generated index or put the corpus into the system prompt.

`knowledge.session(role)` provides native SDK configuration, write hooks, role guidance and `indexPaths` to mention in the prompt. Pass the configuration keys to the existing session entry, retaining `settingSources: []` and the built-in `Skill` tool. This opts into the instance's local skill plugin without importing personal settings or MCP definitions. Skill names are namespaced as `cc-bot-knowledge:<slug>`; metadata comes from the SDK's normal discovery and the body is loaded when the skill is invoked. For a long-running session, use the SDK's native reload method after changing skills, or resume with the same plugin.

The contact index and directory are supplied only to Router. After native SDK compaction, both indexes refresh from their source records before Router receives one lookup line per person. The current first-level shared memory index is supplied directly to ordinary Router turns and to Lead through native assignment and supplement messages. Only the first level is included; open relevant second-level indexes and bodies with native Read or Grep. Open only matching records. During ordinary turns, update an existing record when a confirmed lasting fact changes, and create an entry only for a new durable topic. Native compaction handoffs preserve ongoing work, not long-term memory. These are context boundaries, not OS-level workspace isolation.

## Shared business principles

Put short, standing directions that need to reach multiple roles in the instance's optional `knowledge/memory/principles.md`. Start a level-two section with `Shared` or a comma-separated list of role names, then use one bullet per principle. Keep the details in a normal shared memory entry if they are only needed on demand. A synthetic example:

```md
# Business principles

## Shared
- When a task needs an acceptance test, use the team's existing test resources.

## Work, Review
- Record and check which environment actually handled the acceptance action.
```

A fresh SDK session reads the current file and receives only the bullets that apply to its role. A new Work, Control or Review session can use an update without a service restart. An already running SDK session can still use its existing system prompt.

Resuming the same SDK session ID is not a fresh start, even after a service restart. The first resumed model request uses the SDK's saved system prompt, which can still contain the earlier principles. On the next natural foreground compaction in that resumed session, subsequent requests use the role-scoped principles loaded when the session resumed. This is separate from the SDK's native skill reload described above. Task input, channel history and the ordinary memory or contact bodies are not scanned for principles.



## Learning during ordinary work

Router captures confirmed corrections and lasting team facts from conversation, without creating an extra task just to remember them. Lead learns from verified work even while its business task continues. An explicit learning task starts from relevant memory and then checks primary material with the configured tools. Record reusable methods, when to apply them, and how to verify the result; update the existing topic when evidence changes it. Do not treat a successful probe as proof of a live capability or retain authorization state.

Router and native task assignments include up to three matching lookup pointers from the current memory indexes. The shortlist contains only descriptions and local references, not memory bodies or facts. Read only an applicable entry using the existing tools and check changing facts against the real source. Lookup runs locally. Successful memory edits invalidate the lookup so a later, different task can find the correction.

## 主动记忆

服务关闭项目级自动记忆。旧项目记忆和旧条目继续保留，未经审查不导入。新的共享知识由 Knowledge 保存，私有档案和任务事实分开维护。对话中明确的长期纠正提交 memoryChanges，写入回执失败时不得宣称已保存。任务进入阶段结果、审核、等待、中断、关闭或交付时，账本在同一事务中记录待学习范围。服务沿用现有 tick 合并同一任务的待处理事件。已覆盖的送达通知不单独启动模型。

复盘通过原生 SDK 读取该实例的会话和有关子会话，按消息位置增量取证。只向独立复盘提供有限的外显证据。复盘可查阅共享知识，结构化返回无需修改、证据不足或变更。按完整主题写查询描述、结论、原因、做法和核查线索。合并时保留原条目为简短指引，拆分时同时重写旧文和新增主题。更新需读取原文并匹配版本，冲突重新评估。发生错误最多尝试三次，进程中断后恢复待学习范围。

进化页的已处理数包括同批覆盖的事件，不代表新增篇数。业务读取与独立复盘读取分别计数。应用数属于模型依据当时读取记录和动作给出的判断，不代表业务验收。最近事件可查来源、状态、目标和写入结果。人工评测应使用独立会话及新单据核查判断和实际动作。


## 每日复盘

工作日志仍保留按日统计。沿用实例现有工作日志时间和时区，在有任务记录的一天登记一次 `daily-review`。服务重启后恢复未处理项，不批量补跑历史。复用现有记忆队列，日常任务不会等复盘结束。

独立复盘看当天多件任务的已审结论、返工和中断类型，不读原始聊天、工具流水或凭据。它找对后续类似工作真正有用的共同经验：哪些方法有效，哪些坑应该避开，怎么核验。一个结论至少要有两件独立任务作为线索。已有经验若适用则不改，有新边界就更新原条目，证据不足就不写。写入和索引继续走现有记忆入口，新任务可自然检索；写入或检索不算实际使用。不会新建、修改 Skill，也不会发日报消息。
