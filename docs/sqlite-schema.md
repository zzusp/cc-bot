# CC Bot SQLite 数据字典

以各 Store 的 DDL 为准。列名为实际 SQLite 字段；JSON 内容的字段和枚举以对应 TypeScript 类型为准。除非另写说明，ISO 时间是 UTC；渠道表的整数时间和学习队列的 due 使用 Unix 毫秒。

| 数据库／表 | 用途 | 字段说明 |
| --- | --- | --- |
| channels.sqlite／channel_inbox | 渠道事件收件箱；按渠道、会话、消息、类型和版本去重。 | sequence：内部顺序号；channel：渠道；conversation_id：原会话；message_id：原消息；kind：事件类型；revision：内容版本；body：标准化事件 JSON；received_at：来源接收时间；stored_at：写入时间；handed_off_at：交给处理会话的时间；acknowledged：处理结果编码。 |
| channels.sqlite／channel_control_lookup | 待完成或待重试的 Control 查证。 | sequence：收件箱记录顺序号；intent：查证意图；result：查证结果；retry_at：最早重试时间。 |
| channels.sqlite／channel_correction | 收件事件的更正记录。 | sequence：收件箱记录顺序号；body：更正记录 JSON。 |
| channels.sqlite／channel_intake_pause | 暂停渠道接收处理的断点。 | channel：渠道；after_sequence：暂停的顺序边界；paused_at：暂停时间。 |
| channels.sqlite／channel_assistance_setting | 实例的求助兜底渠道。 | singleton：固定为 1；channel_id：兜底目标引用，未设置时为空。 |
| channels.sqlite／channel_receipt | 渠道发送和回执对账。 | id：本地回执标识；body：目的会话、发送结果与渠道标识等 JSON。 |
| channels.sqlite／channel_material | 渠道消息材料的引用和元数据。 | id：材料标识；body：材料描述 JSON。 |
| channels.sqlite／channel_cursor | 按渠道和会话持久化补拉进度。 | channel：渠道；conversation_id：会话；recovered_through：已补拉到的时间。 |
| tasks.sqlite／tasks | 任务当前状态。 | id：任务标识；body：任务、状态、来源与会话引用等 JSON。 |
| tasks.sqlite／task_events | 已发生的任务事件。 | seq：写入顺序号；id：事件标识；task_id：所属任务；body：事件 JSON。 |
| tasks.sqlite／receipts | 任务侧对外动作与回复的回执。 | id：回执标识；body：任务、用途、结果、时间等 JSON；不等同于渠道侧记录。 |
| tasks.sqlite／schedules | 任务计划定义。 | id：计划标识；body：计划内容及时间定义 JSON。 |
| tasks.sqlite／due_acknowledgements | 已确认的到期提醒，避免重复。 | id：到期事件标识；at：确认时间。 |
| tasks.sqlite／due_suspensions | 暂缓处理的到期提醒。 | id：到期事件标识；reason：暂缓原因；at：记录时间。 |
| tasks.sqlite／model_availability | 当前模型可用状态。 | singleton：固定为 1；status：可用性状态；at：状态更新时间。 |
| tasks.sqlite／learning | 后台记忆学习队列及处理结果。 | id：队列标识；task：任务或每日复盘等来源键；seq：任务事件顺序边界；source：触发类型；session：关联会话；marker：幂等键；state：处理状态；attempt：尝试次数；due：可重试时间；result：输入或结果 JSON；error：失败分类。 |
| tasks.sqlite / channels.sqlite / console.sqlite：console_change_revision | Web Console 真实已提交资源变化的通知版本；不复制业务记录，不参与任务决策。 | scope：资源类别；revision：仅相关记录真实插入、更新或删除时递增。读取者用版本变化发送 SSE 通知，不推送业务正文。 |
| console.sqlite／console_events | 控制台与运行链路事件。 | seq：写入顺序号；id：事件标识；event：含角色、任务或 trace 等信息的事件 JSON。 |
| console.sqlite／lead_execution_turns | 每次 Lead 真实执行耗时；与滚动事件记录分开保存。 | id：执行轮次对应事件标识；task_id：所属任务；milliseconds：实测执行毫秒数。 |
| token-usage.sqlite：native_usage_requests | SDK 已持久化的模型请求用量，独立于控制台事件保留范围。 | id：模型响应 ID（全局去重）；at：最早记录时间；input、output、cache_read、cache_write：真实累计字段，未知为空。 |
| token-usage.sqlite：native_usage_files | SDK 历史增量读取位置。 | path：相对记录路径；device、inode、size、modified：文件身份与版本；committed：已处理的完整行字节位置。 |
| memory-usage.sqlite／usage_totals | 实例记忆读取和搜索统计。 | singleton：固定为 1；since：开始统计时间；reads：读取次数；searches：搜索次数；last_used：最近一次记录时间，不代表记忆已被应用。 |
| memory-usage.sqlite／usage_markers | 实例级使用事件去重。 | id：事件幂等标识；kind：读取或搜索；at：事件时间。 |
| memory-usage.sqlite／usage_entry_markers | 条目级使用事件去重。 | id：事件幂等标识；entry_key：条目索引键；kind：读取或搜索；at：事件时间。 |
| memory-usage.sqlite／usage_entry_totals | 各条目的读取和搜索统计。 | entry_key：条目索引键；reads：读取次数；searches：搜索次数；last_kind：最近事件类型；last_used：最近事件时间。 |
| skill-usage.sqlite／tracking | Skill 统计起点。 | id：固定为 1；since：开始统计时间。 |
| skill-usage.sqlite／observed | 成功的 Skill 调用或文件读取去重。 | id：事件幂等标识；skill：Skill 键；kind：调用或读取；at：事件时间。 |
| skill-usage.sqlite／totals | 按 Skill 汇总使用情况。 | skill：Skill 键；calls：调用次数；reads：读取次数；last_used：最近事件时间。 |

渠道、任务、控制台、记忆统计和 Skill 统计由对应 Store 维护。排查时按任务、会话或 trace 缩小读范围；更改业务状态请走现有应用入口。不要直接删除去重明细、游标、队列或 WAL 文件：它们即使没有界面，也影响恢复、重试或历史指标。

扩展有独立的数据所有权；扩展自行维护其数据库，不随核心应用进行 schema 清理。旧实例可能还保留已下线版本的表。只有确认新旧读写方、回滚影响、记录保留与迁移后，才能通过测试过的版本化迁移清理，不能凭当前源码没有引用直接删。
