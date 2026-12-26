# 渠道接入

渠道只负责收发和保存消息事实。Router 自己决定处理什么、回复谁和是否撤回。没有配置渠道时，仍可使用 CC Bot 的本地入口。

## 接入

- **钉钉：** 使用已登录的官方 `dws` CLI。版本需要提供 `event consume --flatten`、`chat +chat-messages` 和发送回执查询。初始化 `DingTalkChannel` 时传入当前发送身份的 `selfSenderId`（openDingTalkId）、可选的 `profile`、`binary`，以及用于重启后单聊补拉的 `directPeers`（会话 ID → 对端 openDingTalkId）。`listen` 支持指定群、指定单聊、全部群或全部单聊。指定会话还可订阅撤回和表情回应。
- **飞书：** 自建应用配置应用 ID 和 Secret，可选机器人 open ID。长连接模式设置 `CC_FEISHU_MODE=websocket`，不设置 `CC_FEISHU_WEBHOOK_PORT`，在飞书事件配置中选择长连接。官方 SDK 负责连接和重连，无需公网入口。默认 HTTP 回调模式另需事件 Verification Token 和监听端口，启用事件加密时传入 Encrypt Key。将原始回调正文和请求头交给 `FeishuChannel.webhook`，直接返回它给出的 HTTP 响应。两种模式均可订阅接收消息及撤回事件；需要接收表情时，可另外订阅 `im.message.reaction.created_v1` 和 `im.message.reaction.deleted_v1`，并允许应用按 ID 读取原消息所在会话。应用权限按需要开通查看、发送、撤回和下载。
- **本地调用：** `new ChannelStore(path)` 打开 SQLite，`new ChannelGateway({ store, adapters })` 组合已配置的渠道。关闭宿主时先停止入口，再调用 `store.close()`。不同账号配置为不同渠道 ID。

```ts
const store = new ChannelStore(databasePath);
const ding = new DingTalkChannel({ selfSenderId, profile, directPeers });
const channels = new ChannelGateway({ store, adapters: [ding] });

await ding.listen({ kind: "group", conversationId }, (message) => {
  channels.receive(message);
}, {
  recover: () => channels.catchUp(ding.id, conversationId, initialFrom),
  onDisconnect: (error) => reportDisconnect(error),
  signal,
});
```

`initialFrom` 是宿主选择的首次补拉起点。之后用该会话上次成功补拉的截止时间。对多群或多单聊订阅，宿主在 `recover` 中补拉已配置的会话。飞书也可通过相同的 `catchUp` 补拉。没有固定 10 秒补拉，也不为发现编辑而轮询。

独立实例切换测试时，可只在需要接续的具体群聊或单聊订阅上设置 `recoverFrom`：例如 `{"kind":"group","conversationId":"test-room","recoverFrom":"2026-01-01T12:00:00Z"}`。使用确认的交接时刻（UTC），先停止旧实例对此会话的接纳并核对交接前的处理与回执，再启新实例。新实例在首次订阅就绪后从该时刻补拉，包含正好落在此时刻的消息；已有游标时仍从游标恢复。未设置的会话仍从进程启动时开始，不导入旧历史；全群、全单聊订阅不按此选项补拉。不共享旧实例数据库。时间只用于定位补拉范围，交接按[原消息身份与回执核对](independent-uat.md#reconcile-the-cutover-boundary)，不要按时间段直接重放。

## 消息与回执

- SQLite 按渠道、会话、供应商消息 ID、事件类型和明确的版本去重。引用、附件和提及按平台 ID 保存；引用目标暂缺不阻塞新消息。原始发生时间、实时/补拉来源、进入收件箱和交接时间可分别查询。
- `nextBatch(limit)` 从队首取同一个会话连续的消息，遇到另一个会话立即结束；不越过队首。宿主在 Router 接纳后调用 `acknowledge`，未接纳的记录重启后仍可领取。
- 识别为本实例发送的钉钉消息、飞书当前应用消息，或精确匹配同渠道同会话已发送消息 ID 的事件，仍记录在收件箱，但不会交给 Router。DWS 标记只说明客户端，不能标识具体 Agent。同账号其他 Agent 的消息正常接收，不授予本人身份。优先按本实例回执 ID 识别；缺 ID 时只对唯一、同会话、同引用、发送窗口与内容吻合的 DWS 回复做关联。存在歧义的消息留待核实，若始终缺回执可能持续待查。实时、补拉、恢复及只读历史均使用同一归属依据。钉钉同账号或发送人缺失的正文先查原消息。当前 DWS 本人手发消息无 AI 标记，需两次完整按 ID 回读且发送人一致。结果不完整或失败时暂存，10 秒后由收件轮询重查，其他已查明的消息可继续处理。15 秒只用于关联发送回执，超时不能证明是人工消息。已确认自发的各版本不会再交办，其他人对它的表情仍是独立事件。
- `send` 使用宿主提供的操作 ID。只有平台确认并提供消息 ID 时才是 `sent`。钉钉只有发送任务 ID 时是 `pending`，`refresh` 查询原操作，不重发。数据不足是 `unknown`，不会因没有回执就再次发出。引用找不到则以已经选定的原渠道会话发送普通消息。撤回由调用方决定，`recall` 只执行已确认投递的原消息；无法确认结果时为 `recall-unknown`。
- 钉钉支持原生文本、引用、图片图文和文件发送，订阅消息/撤回/表情回应；飞书支持文本、引用、图/文件发送，长连接和回调均覆盖消息、撤回和已订阅的表情回应。两边都能按已有资源引用提取附件。部分平台消息既无稳定资源引用也无补充记录时，无法仅凭正文下载。

资料：[钉钉 IM 事件](https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/main/skills/multi/dingtalk-event/references/event-im-output.md)、[钉钉媒体](https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/main/skills/multi/dingtalk-chat/references/chat/message-media.md)、[飞书回调 SDK](https://github.com/larksuite/node-sdk/blob/main/dispatcher/request-handle.ts)、[飞书发送消息](https://open.feishu.cn/document/server-docs/im-v1/message/create)。

## 暂停和恢复接纳

使用和正在运行的实例相同的 `CC_BOT_DATA_DIR`（默认 `data`），传入该实例配置的渠道 ID，不需要重启：

```sh
node src/operators/channels.ts status dingtalk
node src/operators/channels.ts pause dingtalk
node src/operators/channels.ts resume dingtalk
```

暂停保留已经排队的消息，Router 会继续处理它们和其他渠道。此后到达的该渠道消息仍直接写入 SQLite，但暂不交给 Router；进程重启也不会解除暂停。恢复时立即放行收件箱，同时补拉明确配置的会话；实时推送和补拉重合时仍按原键去重。钉钉使用 `CC_DINGTALK_SUBSCRIPTIONS` 中指定的群聊和单聊；飞书使用 `CC_FEISHU_RECOVERY_ROOMS` 中逗号分隔的会话 ID。运行恢复命令时使用实例自己的渠道配置，只扫描这些会话，不遍历全群。未配置补拉会话时，只放行已入库的消息。若补拉失败，收件箱仍正常工作；重新执行恢复时从各会话已保存的游标继续。平台链接不因暂停而断开；钉钉实际断线时仍按原历史游标补拉。

确认交付回执入账后，即使任务状态来不及更新就重启，服务也会凭原回执补记交付，不会再次发送。若状态查询明确返回失败，则记录失败，任务不标成交付。

普通回复（如进度答复）也核对已有平台发送任务，不重发，不重新启动 Router 或 Control。查询在收件处理之外运行；明确送达或失败会更新渠道回执，关联任务的普通回执同步记账，但不改变任务状态。没有可查的平台任务 ID 时仍保留未知。

### 在控制台新增钉钉收信会话

在「渠道 → 添加渠道 → 钉钉」可以用当前 Bot 已登录的 DWS 账号，按精确名称或钉钉开放 ID 添加群聊/私聊。按名称查询时不会自动选同名或近似结果；也可选择已能由该账号回读验证的自聊。Web 控制台新增渠道默认只接收消息，外发授权按会话单独开启；部署中已有订阅及其发送权限不受新增流程影响。只从本次保存的时间起接收和补拉，不把保存前的历史投进 Router。

保存后由当前实例启动订阅，不需重启。卡片以实际连接状态为准，保存成功不代表钉钉已连接。重复提交相同配置不会创建第二个监听。网页新增项持久化，在同一账号的服务重启后恢复；切换账号不会让旧的新增项接入新账号。暂不支持在网页更换订阅目标或删除订阅。

An operator can set `CC_BOT_CHANNEL_EXTENSION` to an absolute path to a trusted, separately deployed local module. It exports `setupChannel(dataDir, env)` returning `{ adapter, status(), attach(service) }`. Its adapter is registered alongside built-in channels; its settings and credentials remain external to the repository. No extension is loaded by default.

A receive-only extension omits `adapter.send`. Its incoming messages still reach the Router and Lead normally. The operator can describe the authorized platform workflow and installed Skills in Bot settings. The Lead handles that workflow; channel delivery receipts are not generated for direct platform actions. Receive-only channels cannot be configured as outbound assistance destinations.

An ingress extension can also set `adapter.localOnly: true` to keep Router messages in its local conversation. The gateway stores these messages locally without calling a provider transport. Local receipts are distinct from task delivery and cannot be used as external assistance destinations.

### Feishu message resources

For images and files sent by users, CC Bot downloads the resource through Feishu's `GET /im/v1/messages/:message_id/resources/:file_key` API. The Feishu application must have a published version with resource access (`im:resource`) and a message-read scope (`im:message` or `im:message:readonly`) in addition to the event subscription scope used to receive private messages. The narrower receive-event scope alone can deliver the message while still denying resource downloads. When Feishu rejects a resource request, the stored attachment receipt preserves the HTTP/API error detail for diagnosis.

### Feishu images, files and media resources

Feishu user messages can contain `image_key` (image) or `file_key` (file, audio, or video). CC Bot keeps the attachment type and filename from the message, then downloads user-sent resources with:

`GET /open-apis/im/v1/messages/:message_id/resources/:file_key?type=image|file`

Use `type=image` for `image_key`; use `type=file` for `file_key`, including Feishu files, audio and video. This is the message-resource API, not the Drive `file_token` download API. The application must enable the bot and have the published message/resource permissions required by the tenant, including the `im:resource` scope for resource access, plus `im:message` or `im:message:readonly` to read the private message. A receive-event permission alone can deliver the message while still denying its image or file resource.

The same adapter supports outbound Feishu files: it uploads with `POST /open-apis/im/v1/files`, then sends the returned `file_key` as a `file` message. Images use the corresponding image upload and `image` message flow.

## 统一接入指导

本文档保留运行时渠道参考；新增渠道应先遵守 [渠道接入指导](https://github.com/zzusp/cc-bot/blob/main/docs/channel-integration-guide.md) 中的单渠道单会话模型和验收清单。
