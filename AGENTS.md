# CC Bot 开发原则

- **把目标、上下文、可用工具和实际结果给全，怎么做交给模型。** 让模型主动查证、换路径、并行和学习；不要用固定步骤代替 Lead 的判断，也不要为此加模型轮次、重复审核或拦截工具。独立角色审核对外回复，Router 负责对外发送，程序记录真实回执，不替模型下结论。通过本原则审查架构、提示词和工具流程：新增机制应说明它补齐了什么信息或能力，以及为什么不能复用现有机制。
- 只用官方 Claude Agent SDK 运行模型与会话。跨会话通信、并行子代理、工作流优先用 SDK 原生能力。不要自建模型工具、重复通信或编排层。
- Router 路由完整事项；每个事项对应一个 Thread 和一个持久 Lead，补充、进度和查账通知回原 Thread。Lead 负责执行、推进和对外内容，可依 SDK 原生 Agent / Workflow 开内部子会话，但不另建顶层事项。Control 与独立 Review 固定归属 Thread，按需使用；复核是执行中的内部协作，不是任务状态；保存结果和审核意见不移交任务所有权。发给 Bot 外部的消息由 Lead 将审核通过的发送指令交给 Router，Router 只负责投递和回执，不改稿、不复审。已有 Lead 的查账提醒直接交给原 Lead，不经过 Router。旧账本的 work 字段只用于保留原任务、会话和回执兼容性。
- Lead 可自验任务结果，不可自审对外回复。任务结果、进度、求助与截止提醒的实际发送稿由独立的回复审核角色核对；审核只做对抗性审查，指出具体问题、依据和影响，不代写、不改稿、不写记忆。退回原作者修订，修改后的草稿必须单独通过审核；仅措辞问题不得重跑业务。Router 直接作答也通过临时 Review 使用同一个回复审核角色和同一套规则，不建任务；Router 只投递通过审核的稿件。 回复作者交待审稿及其原始请求，不指挥审核过程。审核是独立会话，缺少会影响判断的依据时，自己查授权来源；只有作者知道的事实直接通过 SendMessage 向原作者询问。审核只核对本轮目标、关键证据和能否交付，不重复已完成的检查，不因任务类别默认启动审核专家。仅当一个具体疑点会改变结论、而现有证据不足时，才调用对应专家；非本轮目标的问题不阻断交付。
- Work 需要核对当前任务的状态、来源或回执时，可按需调用 SDK 原生 control-facts 子会话。它只核对当前任务已授权的记录，结果直接返回原 Work，不执行任务管理或对外发送。
- 从空数据和独立配置启动。已有产品行为是验收参照，不继承历史代码、数据结构、工具格式或兼容层。
- 公开仓库只提交通用代码、规则和测试；不提交凭据、运行数据、私有规划或业务记录。
- 只根据可观察的回执判断是否执行或送达，绝不静默重放结果未知的外部动作。测试用本地模拟和独立环境，不指向生产。
- **模型请求正文分层。** Router、Control、临时审核与 Work 都应分清本轮目标、当前输入或证据、历史参考。角色规则和工具定义沿用 SDK 原生字段；只在请求投影分段，不改原文、回执、权限或任务身份，不加推理轮次。字段协议、Router 动态原则例外和验收见 [模型请求正文规范](docs/MODEL-REQUEST-BODY.md)。

- Thread 中角色之间的交接使用 SDK 原生 SendMessage；按任务和接收会话绑定，以接收事件确认。恢复已收到的审核时续原会话，不重发。传输轮不恢复或打断持有原生后台进程的 Lead 执行会话。

- Router 不开临时 Control。先根据当前消息、历史和账本确定事项，复用或恢复原 Lead，收到会话就绪信号后才调用原生 SendMessage。发送轮不重做路由判断；账本确认未执行的交办正常续原任务，不重放原渠道消息。

- 查账只把到期或断点事实交给原会话，供其继续原任务：传任务标识、提醒原因和已有事实，不附带工作指令、处理方案或选项建议。Lead 决定如何处理，查账不代决策。
- **按事项找负责人。** 主负责人跟进整体；需求、技术、验收等有明确分工时按任务中的分工找人，再核实名册和沟通权限。只变更明确指定的分工，不覆盖主负责人，也不改变结果发送对象。

A configured fallback conversation is a destination, not a person. Lead may send a reviewed request through Router without a named recipient or mention. Preserve channel authorization and explicitly private routing; wait only after actual delivery. A conversation-wide response must quote the request.

- **会话消息只传消息。** 用户消息保留原文；跨会话只传协作所需的事实、结果与路由引用；账本只发事实提醒。程序不把执行步骤、操作授权流程、角色设定或提示词拼进消息，也不在会话气泡展示这些字段。各角色用自己的设定决定怎么做。

- **业务求助和运行报障分开。** 业务受阻由 Lead 优先联系事项负责人，找不到人时用兜底会话。确认 Bot 本身的投递或执行链路故障，直接报到配置好的兜底会话，同一问题只报一次；正常等待不报。报障不算原任务回复或回单；可以附有权转发的正文，不转发凭据或只限私聊的信息。

- Router 负责 Bot 渠道的外发；对于只收不发的外部平台，Lead 按用户可配置的 Bot 设定和已安装的 Skill 完成平台内操作。外部平台细节不写进通用仓库，平台实测结果不冒充渠道回执。

Router sends the approved Lead draft to the exact authorized conversation the Lead chose. The destination does not have to be a source of the task; do not switch to another conversation or quote an unrelated message.

- 新文件按 [目录规范](docs/storage-layout.md) 归位。任务沿用同一个目录和 TASK.md；持久状态、交付物和可重建临时文件分开，不自动搬动或清理有引用的旧文件。
