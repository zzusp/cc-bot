# CC Bot

**照常办公，多一位数字同事。**

CC Bot 是基于 Claude Agent SDK 的开源、自托管数字同事。接入公司的钉钉或飞书后，同事照常在群里交代、私聊补材料，不用换软件，也不用学新的操作流程。遇到阻塞时，它主动向负责人询问，后续沿原任务继续。Web 控制台可用于部署与配置、查看任务记录，也可以直接在 Web 交代工作。

[官网](https://zzusp.github.io/cc-bot/) · [快速开始](https://zzusp.github.io/cc-bot/guide/getting-started.html) · [使用手册](https://zzusp.github.io/cc-bot/guide/usage.html)

## 能做什么

- **从一条消息开始。** Router 接到消息，能直接答就答；需要执行，就交给 Lead。
- **在同一个任务接着做。** 消息、工具调用和任务记录可以回看。需要等材料时留下检查时间；有新信息后继续原任务。
- **不必守着等材料。** 需要外部协助时，Lead 先找实际负责人，经 Router 通过已授权会话求助；无人可找时按配置使用兜底。原任务按回复或检查时间继续。
- **知道结果有没有发出去。** 对外消息由 Router 投递，区分已确认发送和回执未知。需要反复做的检查可以另设定时任务。

## 第一次部署

准备 Git、Node.js 24、npm 和可用的模型凭据。先按[快速开始](https://zzusp.github.io/cc-bot/guide/getting-started.html)构建 Web、探测模型并启动本机实例，试一件不需要外发的小任务，再接业务渠道。

| 想做什么 | 从这里开始 |
| --- | --- |
| 写长期适用的工作原则 | [Bot 设定](https://zzusp.github.io/cc-bot/guide/usage.html#bot-settings) |
| 让 Bot 知道谁负责什么 | [先认识联系人](https://zzusp.github.io/cc-bot/guide/usage.html#contacts) |
| 接通钉钉或飞书 | [渠道配置](https://zzusp.github.io/cc-bot/guide/channels.html#channel-setup) |
| 指定 Bot 遇到问题时去哪里求助 | [兜底渠道](https://zzusp.github.io/cc-bot/guide/channels.html#assistance-fallback) |
| 配自己的模型和路由 | [模型与配置](https://zzusp.github.io/cc-bot/guide/models.html) |

官网只提供介绍和文档。任务与文件在你运行的实例中；使用在线模型时，请求会发往你配置的模型服务。[查看数据和权限](https://zzusp.github.io/cc-bot/guide/security.html)。

## 实现与本地开发

Router 负责接收、路由和对外投递，Lead 负责判断、执行和续办，独立 Review 按需复核。每个任务 Thread 还提供固定的独立思考成员 Think，由 Lead 按需通过原生 SendMessage 启动和续接：结合相关信息理解需求背后的原因、关联影响和可选方案，给 Lead 提供依据和建议。Think 与 Lead 并行工作，不代替 Lead 作决定。Router 的查证会话沿用 Router 模型，Lead 的查证助手和 Think 沿用 Lead 模型。[查看模型与配置](https://zzusp.github.io/cc-bot/guide/models.html)

<details>
<summary>任务流、原生交接与 SDK 兼容说明</summary>

建任务时默认在 5 分钟后检查，有预计完成时间时改用该时间。Router 根据对话决定是否简短回应接手。回应时必须带上预计完成时间，暂时估不准就说明何时反馈进展。静默接手也会记录检查时间，只有确认送达的时间承诺才触发到期反馈。无需新增部署配置。

原生交接时，Lead 随本轮消息收到任务上下文，Review 随送审稿收到原始要求与补充要求。协助到期后，Lead 可查询回复、续办或转请他人。文件只有在声明与审核通过的相对路径、类型都一致时才可交付。详见[模型请求规范](docs/MODEL-REQUEST-BODY.md)。这些变化不需要新的部署参数。

Lead 和临时审核在恢复 SDK 会话时按本轮职责重新生成系统提示，保留原会话历史。只读决策与实际执行可以在同一会话中切换。要求执行时，单独的续办指令不能作为完成证据。无需新增部署配置。

Lead 直接处理简单任务。多步骤任务先在本轮内部想清目标、依赖、可并行的检查和验收证据，随即执行。续办时只调整剩余步骤，复用已有结论。检查没有新信息时，推进其他步骤、换来源或等待明确的依赖变化。需要最新状态时重新核实。

一次性并行工作可用 Agent 或 Workflow。需要持续协作时，Lead 根据分工自定团队规模，也可以独自完成。ListAgents 只查看会话。Lead 用 SendMessage 向本轮专属前缀下的新成员首次派活时，系统按名启动独立 SDK 会话。同名追问沿用原会话，需要更多人时再按新名字派活。成员共享任务工作区，各自保留对话上下文，随本轮结束关闭。无需新增部署配置。

当前锁定的 SDK 0.3.341 可能在会话改名之前返回初始化结果。接收方发布地址前，宿主会读取本实例的 `claude/sessions/<pid>.json`，核对进程、名字和通信地址。升级 SDK 时需复验该注册记录和跨会话收发。

</details>

## 回复起草和审核

Router 负责直答，Lead 负责任务回复。两者在同一次 SDK 输出中先写内部 outline（回复对象、回复目的、核心结论、已完成事项、原因、下一步、负责人和时间），再由模型组织自然正文；按需填写，空项省略。

Router 对自己的最终回复负责，直接投递，不创建独立审核会话。Lead 将待审正文和对应证据交给独立 Review；审核只指出问题，不代写。Lead 根据意见修订，审核通过后由 Router 原文发送。

Router 按当前消息来源关联可用图像及引用；Lead 的审核可查授权原始证据。控制台保留历史退稿记录，未发送的旧问题仍可由原 Router 继续处理。

默认测试外，可按真实模型测试配置运行 `node --test test/live/reply-critique.ts`，核对 Router 直接回复的 outline 与正文，以及 Lead 到点汇报的独立审核。会产生模型费用。

## Run locally

Use Node.js 24.

```sh
npm ci
npm run check
npm test
npm start
```

The console defaults to `http://127.0.0.1:8040`. For the authenticated Web console, follow the build and login steps in the quick-start guide. For remote access, set `CC_BOT_CONSOLE_HOST` and `CC_BOT_CONSOLE_TOKEN`, and put it behind HTTPS.

Set provider credentials using the official SDK environment for your provider, outside the checkout. `CC_BOT_MODEL` selects the model. To test a connection without starting the service, use:

```sh
npm run probe -- "Reply with CC Bot ready."
```

`CC_BOT_DATA_DIR` defaults to `data/`. Use a separate directory per instance. `CC_BOT_WORKSPACE` defaults to that directory's `workspace/`. A working directory is not a security sandbox; run under the intended user or container. CC Bot does not load personal Claude settings by default.

See [CC Bot storage layout](docs/storage-layout.md) for file ownership, task folders, and cleanup boundaries.

## Optional channels

- **DingTalk:** install the official DWS CLI and configure its account outside CC Bot. Set `CC_DINGTALK_SELF_ID`, optionally `CC_DINGTALK_BINARY` and `CC_DINGTALK_PROFILE`, and set `CC_DINGTALK_SUBSCRIPTIONS` to a JSON array. The supported shapes are shown in [Channel adapters](docs/channels.md).
- **Feishu:** set `CC_FEISHU_APP_ID` and `CC_FEISHU_APP_SECRET`, optionally `CC_FEISHU_BOT_ID`. Subscribe to `im.message.receive_v1` in Feishu and choose one delivery method.
  - **Long connection** for custom apps: set `CC_FEISHU_MODE=websocket`, leave `CC_FEISHU_WEBHOOK_PORT` unset and select long connection in Feishu. The official SDK connects outbound and handles reconnects. No public endpoint or verification token is needed.
  - **Webhook** (default): set `CC_FEISHU_VERIFICATION_TOKEN`, `CC_FEISHU_WEBHOOK_PORT` and, for encrypted events, `CC_FEISHU_ENCRYPT_KEY`. Expose `POST /feishu/events` through HTTPS and configure that callback in Feishu.
- With neither configured, the service and console start on empty data. They do not contact channels.

The Dockerfile packages the runtime and console. The console listens on container loopback unless explicitly configured. Supply secrets at runtime and mount a fresh data directory writable by the container's `node` user. If using DingTalk, supply the official DWS executable separately. No other Bot's databases, credentials or logs are needed for a fresh install.

Use the [independent UAT runbook](docs/independent-uat.md) for setup, acceptance, and rollback.

Lead 根据上下文独立判断向谁求助、是否需要同步进展。两条消息可以同轮按任意顺序交给 Router，各自审核、投递和记录回执。汇报不代替求助，也不会把未完成的任务标为已交付。

## Attachment delivery

Lead decides what to send and who should receive it from the conversation history. The draft carries the destination conversationId in route. Review checks the content and audience together. Router uses the same address for text and attachments. An unavailable or ambiguous destination stops delivery. DingTalk resolves the peer from the conversation, independently of the sender of the last message. Failed or uncertain delivery never switches conversations.

## What is checked

The default tests use local fixtures for channel transports and model responses. They exercise the real SDK process, native peer messages, Workflow completion, ordered ingress, review and rework, and delivery receipt handling. They do not claim acceptance by a live DingTalk or Feishu tenant.

### 真实模型压缩回归

在独立测试环境设置 `CC_BOT_MODEL`、`ANTHROPIC_AUTH_TOKEN` 或 `ANTHROPIC_API_KEY`（两种凭据任选其一），按需设置 `ANTHROPIC_BASE_URL`。用 `node --test test/live/compact.ts` 单独运行。此命令会产生真实模型费用，包含两次约 9 万输入 tokens 的长会话以及摘要和恢复请求。默认 `npm test` 和 CI 不调用付费模型。

测试用合成任务和独立临时目录，不接业务渠道。Router 按事项保留来源、授权、承诺和送达状态，Lead 保留验收条件、证据、失败原因及仍有效的审核交接。两者都应省略无后续依赖的归档事项和过期地址。触发方式及验证范围见[独立验证说明](docs/independent-uat.md)。

钉钉共用账号的消息先核实归属。本人手发消息可正常进入 Router，查证不可用时会延迟。详见[渠道说明](docs/channels.md)。

同账号的其他 DWS Agent 仍可发来消息。与本实例待确认发送无法区分的消息会留在收件箱待查。

## 主动记忆

服务复用任务账本和 SDK 历史，按证据增量异步复盘。共享知识由实例目录统一维护。参见 [学习、纠正和验收](docs/knowledge.md#主动记忆) 和 [独立环境要求](docs/independent-uat.md)。

## Lead 送审回信

Lead 送审成功后，在 SDK 工具回调里等审核方发信或结束，最多 30 秒。只有原 Lead 收到匹配的原生回信才算消费。改稿沿用审核会话，使用新的回信标识。非最终结论需要跟进时，原 Lead 要给出类型、负责人、下一步和检查时间。

Lead 在决定等待前先检查依赖和时间。新跟进计划无需依赖任务 ID。等待他人反馈需要已送达的协助回执和期限。求助正文由 Lead 写明必要的回复期限，系统不会再追加时间。到期后，原 Lead 明确选择关闭且无需外发时，账本记录原因并结束等待。需要经办人授权、提供材料或操作时，Lead 先用 assist 发起求助。责任人不明时按实例配置求助定位，不能把发起人当作经办人。等待队友、后台结果或已约定的检查点无需先对外汇报。Lead 用结构化决定提交计划，原会话实收回件或到期提醒后继续。部分回复后，由 Lead 判断继续等哪项求助并提交对应回执，不限轮次，校验失败时将具体原因交回原 Lead。求助回执晚到时计划暂存，确认发送后才生效。新轮次的收尾记录随任务保存在 SQLite，重启沿用原会话和最多两次补做的预算，旧任务不批量迁移。

### Lead 外部求助兜底

- `CC_ASSISTANCE_FALLBACK_CHANNEL`：可选的唯一兜底渠道 ID。必须是在 Bot 中已配置、支持核验私聊对象的外发渠道，例如 `dingtalk`。没有此项时不启用兜底。
- `CC_ASSISTANCE_FALLBACK_RECIPIENT`：可选的明确协调人姓名，供 Lead 在实际负责人不明时选用。它不是自动代填的收件人；Lead 必须明确点名，并请对方协助找负责人。不得把渠道标识当作收件人。
- 优先找该事项的负责人；没有合适的原渠道时，才用兜底私聊。私聊找不到不发群聊。渠道接收或结果未知不等于请求已发出；仅有实际外发回执和检查时间才进入等人回复。

The channel card overflow menu can set or clear the single fallback. A subscription card binds its actual conversation; a provider card binds the provider. This override takes effect immediately and never grants outbound permission or chooses a recipient. A private-only request still cannot use a group fallback.

### OpenAI Chat Completions through a local gateway

The Claude Agent SDK still uses Messages for sessions and tools. To run Chat Completions models, deploy a private translator such as LiteLLM with a Messages endpoint. Configure its OpenAI upstream with the same gateway base as `ANTHROPIC_BASE_URL`, appending `/v1` once, and supply the upstream key to the translator. Keep its port private and require a separate bridge token. For example, a LiteLLM model entry can map `model_name: "*"` to `model: "openai/*"` with `api_base: os.environ/OPENAI_API_BASE` and `api_key: os.environ/OPENAI_API_KEY`.

In LiteLLM, explicitly set `litellm_settings.use_chat_completions_url_for_anthropic_messages: true` to route Messages to Chat Completions. Without this setting, some versions use the Responses endpoint. Set `litellm_settings.drop_params: true` for unsupported optional parameters and `router_settings.num_retries: 0` to avoid additional proxy retries. Configure the proxy master key separately from the upstream API key.

Set these variables on CC Bot and restart:

- `CC_BOT_OPENAI_MODEL` sets the default model for roles without explicit selections.
- `CC_BOT_OPENAI_BRIDGE_URL` points to the translator base, e.g. `http://cc-openai:4000` on a private Docker network.
- `CC_BOT_OPENAI_BRIDGE_TOKEN` authenticates the SDK to that translator.

The model catalog shows the upstream URL for the deployment-managed `openai-chat` route. Add model IDs there and select them per role. The original `claude` route remains selectable. To disable the bridge, first move any roles explicitly assigned to `openai-chat` to another route. Remove the three bridge variables and restart. Unassigned roles use the original Claude default. The inactive route disappears from the catalog and is omitted on the next settings save. Verify streaming and tool use before switching models. The CLI probe uses the Work role settings.

### ChatGPT 订阅（OAuth）

CC Bot 支持 OpenAI 官方 [Sign in with ChatGPT](https://developers.openai.com/siwc/token-sharing-open-source) 的订阅用量接入。符合条件的 ChatGPT 账号可授权 CC Bot 使用订阅额度，无需 API Key。它是独立的模型路由，不取代 Claude Agent SDK 或原有 API Key 路由。

- 本机启动 CC Bot 后，在「系统设置 → 模型与 API → ChatGPT 订阅」点击 Continue with ChatGPT，打开授权页并完成登录。「获取模型」读取账号当前可见模型；在「模型分工」选择对应的 ChatGPT 路由及模型，按现有设置方式重启生效。
- ChatGPT 订阅区域可选独立 HTTP、HTTPS 或 SOCKS5 代理，OAuth 后端、模型发现、推理和 token 统计共用，其他模型和渠道不受影响。
- 任意角色都可以单独使用订阅路由。推理档位、上下文窗口和输入能力仍在模型配置中设置；模型是否可用、额度和实际请求结果以 OpenAI 返回为准。用量在 [ChatGPT 设置](https://chatgpt.com/settings/usage) 管理。
- 本机也可使用 `npm run chatgpt:login` 完成授权。自定义数据目录请沿用 `CC_BOT_DATA_DIR`。命令支持 `list`、`login <profile-id>`（重新授权）、`models <profile-id>`、`logout <profile-id>`，不输出 OAuth tokens。
- 云端自托管参见[部署指引](docs/chatgpt-subscription.md)，不要将授权回调暴露到公网。模型运行在原生 Claude SDK 内，模型请求由本机桥接器转换为官方 Responses API；不使用 Codex 的客户端身份、私有端点或共享访问令牌。
