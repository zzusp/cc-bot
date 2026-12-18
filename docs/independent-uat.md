# Independent UAT deployment

Keep the first rollout separate from any existing Bot. Use an approved UAT model identity and a dedicated test account or app for each channel you want to exercise. Connection settings live in the environment's secret store, not in this repository; do not mount another Bot's configuration or data. CC Bot uses its own SQLite files and needs no additional PostgreSQL or Redis instance.

## Start with a clean image

1. Build the reviewed commit and record the commit SHA and resulting image digest. Use that digest for the acceptance run. The repository's `Container smoke` check proves the image starts without providers or channels; it is not tenant acceptance.
2. Allocate a fresh persistent volume writable by the image's `node` account and mount it at `/opt/cc-bot/data`. Start with a single replica. Keep the original service unchanged.
3. The image starts without console settings and listens on loopback inside the container. To open it from the Docker host, explicitly set `CC_BOT_CONSOLE_HOST=0.0.0.0` and supply `CC_BOT_CONSOLE_TOKEN` at runtime; publish only to host loopback with `-p 127.0.0.1:8040:8040`. Sign in as `operator` with that token. For remote viewing, use the intended private, authenticated HTTPS endpoint.
4. Set `CC_BOT_MODEL` and the official SDK provider variables through the runtime secret store. Run `npm run probe -- "Reply with CC Bot ready."` from the image before attaching a channel. Confirm the answer and the requested model in the provider’s request record. If the probe fails, check the SDK error category (for example `authentication_failed` or `rate_limit`). When the SDK reports `unknown`, verify the reason in the provider’s request record before enabling a channel.
5. Enable one test channel at a time. Use [Channel adapters](channels.md) for the exact DWS subscription or Feishu callback settings. Supply DWS executable and its independent account configuration only for DingTalk. Restrict a Feishu test app and the subscribed DingTalk conversations to their test audience. In Docker, the Feishu callback also defaults to container loopback: when the HTTPS proxy is on the Docker host, set `CC_FEISHU_WEBHOOK_HOST=0.0.0.0`, `CC_FEISHU_WEBHOOK_PORT=8081` and publish the separate port with `-p 127.0.0.1:8081:8081`. Forward only `POST /feishu/events` with its original body and headers; do not forward the console on this route.

For an [Anthropic Messages gateway](https://code.claude.com/docs/en/llm-gateway-protocol), set the base URL that serves the SDK's `POST /v1/messages`. Do not use a full `/v1/messages`, `/v1/chat/completions`, or `/v1/responses` URL as the base. An SDK `model_not_found` can mean the route itself returned 404. Check the route and model together in the gateway request record; neither an `unknown` error nor an empty reply proves the endpoint is compatible.

Text alone does not verify tools. Place a file containing a fixed, non-secret marker in the isolated workspace, then use the same probe to ask for the marker via native `Read`. Verify the returned marker, first and final stream events, tool result, selected model and usage in the authorized runtime and gateway records. Do not copy credentials or payloads to the report.

### 图片审核验收

在新镜像中用临时工作目录、模拟收发和真实模型验证。给 Router 一张只在图中包含随机标记的 PNG，核对初审收到图片且正确回复只发送一次。再注入错误图中文字，检查独立审核驳回、复审仍有原图、仅修正稿发送。控制台应只显示一次用户消息，改稿显示审核意见。不要重放真实来信。

## Optional GitHub evidence reads

Control can read issues, pull requests, and Actions runs or job records through the [official GitHub read-only MCP server](https://github.com/github/github-mcp-server/blob/main/docs/server-configuration.md#read-only-mode). The runtime needs HTTPS access to `https://api.githubcopilot.com/mcp/readonly`. No GitHub tool is configured by default; Router, Work, Review, and the Control reply relay do not receive this connector.

Have the GitHub owner approve a dedicated [fine-grained personal access token](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens) for only the selected, approved repositories: **Contents: Read**, **Issues: Read**, **Pull requests: Read**, and **Actions: Read**. Do not reuse a personal CLI login, a classic PAT, or a write-capable Bot credential. Provision the token outside Git and chat as the key `token` in a dedicated Kubernetes Secret (for example `cc-bot-github-read`). Mount that Secret read-only in the CC Bot container at `/var/run/secrets/cc-bot-github-read` and set `CC_BOT_GITHUB_READ_TOKEN_FILE=/var/run/secrets/cc-bot-github-read/token`. This variable contains a file path, not the token. The file must be readable by the Bot process. Without a configured, readable and non-empty file, Control, Work and Review continue without GitHub tools.

For UAT, ask the Bot for a known non-sensitive issue or PR record and its linked Actions run. Check that Control cites the record and distinguishes a skipped job, a successful build, and a recorded deployment. An Actions result or issue comment is not a direct check of the running production service. Do not run a workflow or use private log payloads for this smoke test.

## DingTalk in a Linux container

Provide a pinned [official DWS Linux release](https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/releases) matching the container architecture. Verify the release checksum, mount the executable read-only in the CC Bot container, and set `CC_DINGTALK_BINARY` to its path. The base image does not install DWS. Check that the chosen version advertises `event consume --flatten --group`, `chat +chat-messages`, and `chat +messages-send`; these checks do not establish account access.

Use a separate, writable persistent home for the CC Bot process when provisioning the approved test account. For example, use a dedicated home under the new persistent volume: `HOME=/opt/cc-bot/data/dws-home` and `DWS_CONFIG_DIR=/opt/cc-bot/data/dws-home/.dws`. Persisting only `DWS_CONFIG_DIR` is not enough: [DWS also stores the encrypted sign-in state and its key under the Linux home](https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/v1.0.63/internal/keychain/keychain_linux.go). Sign in using the official CLI as the same runtime user with that home; set `CC_DINGTALK_PROFILE` and `CC_DINGTALK_SELF_ID` for that account. Configure only the approved test conversation in `CC_DINGTALK_SUBSCRIPTIONS`. Reuse the same dedicated home after replacement, never the installed host profile or another Bot's home.

## Accept on the real route

- Send one status request with a known result in the same test conversation and one new task that requires Work. Observe Router take the message, dispatch the work, review the outcome and send back to the intended conversation. Capture channel message IDs, SDK session ID, task events and confirmed delivery status without including credentials or private message bodies.
- Send two related updates, restart while one is queued, and check that the queued record is processed once and already completed deliveries are not repeated. Check Work resumes using its original SDK session ID. If a send effect is still unknown, reconcile the existing effect before considering any replacement.
- Record a native [`compact_boundary` event](https://code.claude.com/docs/en/agent-sdk/typescript#sdkcompactboundarymessage) when foreground compaction occurs. Check that Router continues the open task with its latest decision and next action, still knows when to use Control, Work and Review, and can read the current shared memory and one-line-per-contact index on demand. Restart and check the same SDK session continues. Do not infer provider trigger thresholds from a local estimate.
- Before switching any real conversation, record the current deployed digest and its volume, then rehearse a rollback on the dedicated UAT instance: stop the candidate, restore the previous compatible image without starting both readers, and confirm no delivered reply is repeated. If no compatible previous release exists, stop the candidate and leave its volume intact without attaching it to the old system.

## Reconcile the cutover boundary

1. Stop admission for the selected conversation on the old instance and let its already admitted work finish. Before starting the new receiver, record the cutover UTC time, the known source identities in the overlap and their outcomes: confirmed with receipt ID, handled without a send, pending with the original send reference, unknown, or confirmed never processed. Keep the volumes separate.
2. Use the UTC time as a history coverage hint. A message can arrive after the pause with an earlier provider timestamp, and walking back the starting time can pick up already handled messages. Compare overlapping channel history with the old intake, the new intake, and the two receipt records by channel/account, conversation ID, message ID, event kind, and revision as applicable.
3. Keep confirmed and otherwise handled messages with their original owner. Resolve pending and unknown sends against the original operation rather than sending again. Correct a confirmed omission only if authorized and definitively never processed: use the existing verified receiver with the original source identity. Do not import the old database or replay a time window. Record any unaccounted or late arrivals separately and recheck them before calling the cutover complete.

The isolated DingTalk rehearsal uses separate empty databases: an exact-boundary message seen both live and in history, a message sent during the gap, and a new message after restart each get one confirmed receipt. A deliberately late, pre-boundary message stays unprocessed with a time-only cutoff; moving the cutoff back in the same scenario repeats an already confirmed source. These checks do not exercise a real test conversation.

The isolated image checks use synthetic responses and local transports. A live UAT result requires credentials for the specific provider and channel and the receipts above.

The SDK retains and resumes the compacted transcript; Host does not add a compaction scheduler or replay the original history. Its [idle compaction setting](https://code.claude.com/docs/en/env-vars) is off; native foreground compaction remains enabled. Stable role guidance and knowledge paths are supplied as SDK system instructions, not copied into each turn. The loopback regression drives actual SDK compaction with simulated provider usage and a scripted summary, so it verifies the boundary, context continuity, and native file reads, not a particular live provider's threshold or summary quality.

### 回复审核验证

本次无需部署参数或数据迁移。独立环境按 README 运行真实模型回复回归，核实作者先输出内部草稿再写正文，已知负责人和汇报时间各归其位，简单回复没有空项占位。草稿误读事实和正文改错数量均须退稿、修订、复审，模拟渠道只收到通过的正文。旧会话可能沿用旧提示，含不同替换正文的裁决不能授权发送，需由原作者重新提交审核。

### 真实模型压缩验证

按 README 配置测试模型，运行 `node --test test/live/compact.ts`。使用官方 SDK、项目角色提示和隔离的合成输入，关闭工具。短用例执行原生 `/compact`，长用例仅在测试进程设置 100000 的自动压缩窗口并输入大量归档记录。必须收到对应的 `compact_boundary` 和 `PostCompact` 摘要，随后用相同会话 ID 重启 SDK，在不重发任务的情况下检查回答。模型计量或 SDK 版本不同可能使自动场景未达到触发条件，此时测试失败。不要用手动压缩或伪造用量替代。

本轮无需调整部署参数。既有会话恢复时可能暂时沿用旧系统提示，参见[会话恢复说明](knowledge.md)。验收新提示请使用独立新会话。该回归不验证实际投递、工具副作用或线上会话的切换时间。

### Native device authorization

The task Lead starts an approved operation using the service’s official client through native tools. No service-specific command or task registration is required. The runtime observes actual tool output, independently reviews the handoff, and sends a confirmation only to the verified account holder. The account holder follows the provider’s verification instructions; a reply only returns the same operation to Lead for verification. Task details do not display the authorization block.

升级共用账号渠道后，核对实际挂载的渠道源码和消息查询权限。用隔离账本回放已知 Bot 和本人消息，检查重启后 Bot 消息无交接时间、本人消息仅交接一次。不要重放真实发送操作或清空原账本。

同账号的其他 DWS 客户端也需作为独立对照样本。区别依靠本实例自己的发送账本，请勿将多个 Agent 的发送记录混用。

## 独立记忆验证

使用 Node 24 和锁文件指定的 SDK。在持久化的实例目录中保留 tasks.sqlite、claude 和 knowledge，确保同一数据目录仅运行一个服务。首次启动会新增 learning 表和事件触发器，不扫描历史任务。升级前按常规流程留存一致的实例快照。不要复制业务会话或真实账号资料到测试目录。

在已配置隔离模型访问的进程内运行 `node docs/acceptance/proactive-memory/scripts/native.ts`。脚本使用临时目录和随机规则，调用真实模型，未配置渠道。核对控制台进化页的复盘状态、重启恢复及模型用量。失败时按任务和错误分类检查会话文件、模型可用性或写入权限，禁止通过重放业务动作修复学习。

### 送审时序核验

无新增配置。用隔离账本与测试渠道运行一次延迟审核，核对原 Lead 的 peer 回信、后续动作和渠道回执。退稿后改稿应收到新标识的独立结论，缺字段的跟进计划须修正后落账。只看到入队或空闲通知不能判通过。

升级后，已通过非最终审核、跟进计划缺字段且因无进展停放的旧断点会生成一次修正提醒。核对原 Lead 的后续决定和新计划，不要手工清空停放记录。

巡检会向原 Lead 提供当前时间。新跟进计划仅支持时间和已确认的协助回执，不传依赖任务 ID。升级前的前置任务仍可按原事件唤醒。验证旧格式和已过期的检查时间时，应看到原 Lead 在本次断点内重新决策，不能自动顺延。旧版残缺计划在新版时间校验下仅有一次修正提醒。

验证求助时先模拟无回执、发送中和已送达。原生 Lead 对外任务缺少本轮送达证据时应阻止定时等待。核对责任人、协助消息 ID、原始回复期限和约定的复查时间。确认求助正文没有重复追加期限，接单回复仍保留预计时间。到期后让原 Lead 选择无需外发的关闭决定，确认关单原因已记录且再次查账不重复唤醒。跨渠道按姓名联系只允许任务已关联、身份唯一且可发送的私聊。

### 核对 Lead 投递地址

无需改配置或迁移数据。用独立模拟账号让授权人、收件人和协助人在三个会话发言，核对 Lead 提交的 route 为收件会话 ID，审核所见、Router 交接和最终回执指向同一会话。钉钉私聊文件要核对接收账号。缺失或冲突的地址不得改投，失败或结果未知先查原回执。升级前中断的多会话事项由原 Lead 根据实际记录重新决定，禁止自动重发。

### 同轮求助与汇报

无需变更部署配置。用独立渠道执行同一事项，分别验证先求助、先汇报和仅求助。按任务核对两份原稿、审核意见、接收会话和渠道消息 ID。汇报被拒或失败时求助仍然独立生效，求助在途时不因汇报成功进入等待。不要用真实业务消息试发。
