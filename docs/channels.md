# 渠道接入

渠道只负责收发和保存消息事实。Router 自己决定处理什么、回复谁和是否撤回。没有配置渠道时，仍可使用 CC Bot 的本地入口。

## 接入

- **钉钉：** 使用已登录的官方 `dws` CLI。版本需要提供 `event consume --flatten`、`chat +chat-messages` 和发送回执查询。初始化 `DingTalkChannel` 时传入当前发送身份的 `selfSenderId`（openDingTalkId）、可选的 `profile`、`binary`，以及用于重启后单聊补拉的 `directPeers`（会话 ID → 对端 openDingTalkId）。`listen` 支持指定群、指定单聊、全部群或全部单聊。指定会话还可订阅撤回和表情回应。
- **飞书：** 自建应用配置应用 ID 和 Secret，可选机器人 open ID。长连接模式设置 `CC_FEISHU_MODE=websocket`，不设置 `CC_FEISHU_WEBHOOK_PORT`，在飞书事件配置中选择长连接。官方 SDK 负责连接和重连，无需公网入口。默认 HTTP 回调模式另需事件 Verification Token 和监听端口，启用事件加密时传入 Encrypt Key。将原始回调正文和请求头交给 `FeishuChannel.webhook`，直接返回它给出的 HTTP 响应。两种模式均可订阅接收消息及撤回事件；需要接收表情时，可另外订阅 `im.message.reaction.created_v1` 和 `im.message.reaction.deleted_v1`，并允许应用按 ID 读取原消息所在会话。应用权限按需要开通查看、发送、撤回和下载。
  - 同一应用复用一个事件入口，每个会话独立展示为渠道，按飞书会话 ID 绑定、授权和选择兜底。控制台支持粘贴会话 ID 或通过飞书群搜索选定群 ID。需允许应用读取群信息，搜索结果只包含机器人可见的群。
  - `CC_FEISHU_RECOVERY_ROOMS` 中的会话按部署配置收发。网页保存的订阅按会话授权，二者重叠时优先采用网页授权。新增的网页渠道默认关闭外发。
  - 升级前请检查现有飞书会话。未配置的会话进入「待收录渠道」，推送消息按原键存入收件箱，不交办、不外发。网页收录后沿用原历史，已存档的消息不会因重复推送而重新交办。新收录的会话记录收录时间，早于收录时间的迟到推送只存档。回读旧引用时同时核对会话 ID 和消息 ID。
  - 在飞书渠道卡片菜单中可单独暂停、恢复或重试补拉。暂停后新消息仍入库，恢复只补拉该会话。命令行使用渠道标识可单独操作，使用 `feishu` 仍作用于整个应用。
  - 网页创建的渠道可在卡片菜单中选择「删除渠道」并确认。若正在用作兜底，先更换或取消兜底。部署配置管理的会话需调整部署配置。删除后停止该会话的交办和外发，保留任务、历史、收件箱、回执及地址关联。已有记录或收到新消息的会话可从「待收录渠道」重新收录，旧消息不会重新交办，外发需重新授权。
  - 发送回执若明确给出不同的会话 ID，结果记为未知，保留原操作记录且不自动重发。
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

`initialFrom` 是宿主选择的首次补拉起点。之后用该会话上次成功补拉的截止时间。对多群或多单聊订阅，宿主在 `recover` 中补拉已配置的会话。飞书长连接首次就绪和重连时会通过相同的 `catchUp` 补拉当前已配置的会话。请给应用授予对应会话的历史读取权限。没有补拉游标时，新网页订阅从收录时间开始，旧配置和部署会话从本次连接启动时间开始。某个会话补拉失败时保留原游标，卡片提示异常，其他会话继续补拉。没有固定 10 秒补拉，也不为发现编辑而轮询。

独立实例切换测试时，可只在需要接续的具体群聊或单聊订阅上设置 `recoverFrom`：例如 `{"kind":"group","conversationId":"test-room","recoverFrom":"2026-01-01T12:00:00Z"}`。使用确认的交接时刻（UTC），先停止旧实例对此会话的接纳并核对交接前的处理与回执，再启新实例。新实例在首次订阅就绪后从该时刻补拉，包含正好落在此时刻的消息；已有游标时仍从游标恢复。未设置的会话仍从进程启动时开始，不导入旧历史；全群、全单聊订阅不按此选项补拉。不共享旧实例数据库。时间只用于定位补拉范围，交接按[原消息身份与回执核对](independent-uat.md#reconcile-the-cutover-boundary)，不要按时间段直接重放。

## 消息与回执

- SQLite 按渠道、会话、供应商消息 ID、事件类型和明确的版本去重。引用、附件和提及按平台 ID 保存；引用目标暂缺不阻塞新消息。原始发生时间、实时/补拉来源、进入收件箱和交接时间可分别查询。
- `nextBatch(limit)` 从队首取同一个会话连续的消息，遇到另一个会话立即结束；不越过队首。宿主在 Router 接纳后调用 `acknowledge`，未接纳的记录重启后仍可领取。
- 识别为本实例发送的钉钉消息、或精确匹配本实例同渠道同会话投递回执消息 ID 的飞书事件，仍记录在收件箱，但不会交给 Router。DWS 标记只说明客户端，不能标识具体 Agent。同账号其他 Agent 的消息正常接收，不授予本人身份。优先按本实例回执 ID 识别；缺 ID 时只对唯一、同会话、同引用、发送窗口与内容吻合的 DWS 回复做关联。存在歧义的消息留待核实，若始终缺回执可能持续待查。实时、补拉、恢复及只读历史均使用同一归属依据。钉钉同账号或发送人缺失的正文先查原消息。当前 DWS 本人手发消息无 AI 标记，需两次完整按 ID 回读且发送人一致。结果不完整或失败时暂存，10 秒后由收件轮询重查，其他已查明的消息可继续处理。15 秒只用于关联发送回执，超时不能证明是人工消息。已确认自发的各版本不会再交办，其他人对它的表情仍是独立事件。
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

暂停保留已经排队的消息，Router 会继续处理它们和其他渠道。此后到达的该渠道消息仍直接写入 SQLite，但暂不交给 Router；进程重启也不会解除暂停。恢复时立即放行收件箱，同时补拉明确配置的会话；实时推送和补拉重合时仍按原键去重。钉钉使用 `CC_DINGTALK_SUBSCRIPTIONS` 中指定的群聊和单聊；飞书合并 `CC_FEISHU_RECOVERY_ROOMS` 中逗号分隔的会话 ID 与控制台已配置的会话并去重。运行恢复命令时使用实例自己的渠道配置，只扫描这些会话，不遍历全群。未配置补拉会话时，只放行已入库的消息。若补拉失败，收件箱仍正常工作；重新执行恢复时从各会话已保存的游标继续。平台链接不因暂停而断开；钉钉实际断线时仍按原历史游标补拉。

确认交付回执入账后，即使任务状态来不及更新就重启，服务也会凭原回执补记交付，不会再次发送。若状态查询明确返回失败，则记录失败，任务不标成交付。

普通回复（如进度答复）也核对已有平台发送任务，不重发，不重新启动 Router 或 Control。查询在收件处理之外运行；明确送达或失败会更新渠道回执，关联任务的普通回执同步记账，但不改变任务状态。没有可查的平台任务 ID 时仍保留未知。

### 在控制台新增钉钉收信会话

在「渠道 → 添加渠道 → 钉钉」可以用当前 Bot 已登录的 DWS 账号，按精确名称或钉钉开放 ID 添加群聊/私聊。按名称查询时不会自动选同名或近似结果；也可选择已能由该账号回读验证的自聊。Web 控制台新增渠道默认只接收消息，外发授权按会话单独开启；部署中已有订阅及其发送权限不受新增流程影响。只从本次保存的时间起接收和补拉，不把保存前的历史投进 Router。

保存后由当前实例启动订阅，不需重启。卡片以实际连接状态为准，保存成功不代表钉钉已连接。重复提交相同配置不会创建第二个监听。网页新增项持久化，在同一账号的服务重启后恢复；切换账号不会让旧的新增项接入新账号。暂不支持在网页更换订阅目标或删除订阅。

An operator can set `CC_BOT_CHANNEL_EXTENSION` to an absolute path to a trusted, separately deployed local module. It exports `setupChannel(dataDir, env)` returning `{ adapter, status(), attach(service) }`. Its adapter is registered alongside built-in channels; its settings and credentials remain external to the repository. No extension is loaded by default.

A receive-only extension omits `adapter.send`. Its incoming messages still reach the Router and Lead normally. The operator can describe the authorized platform workflow and installed Skills in Bot settings. The Lead handles that workflow; channel delivery receipts are not generated for direct platform actions. Receive-only channels cannot be configured as outbound assistance destinations.

An ingress extension can also set `adapter.localOnly: true` to keep Router messages in its local conversation. The gateway stores these messages locally without calling a provider transport. Local receipts are distinct from task delivery and cannot be used as external assistance destinations.

### 飞书联系人、合并转发和投递查询

复用当前自建应用的机器人身份和 `tenant_access_token`。管理员在飞书开放平台的权限管理中开通所需的应用权限，配置通讯录数据范围和应用可用范围并发布生效。无需个人登录或在控制台粘贴令牌。

| 功能 | 飞书接口 | 应用权限 |
| --- | --- | --- |
| 按完整姓名查找 | [POST /directory/v1/employees/search](https://open.feishu.cn/document/directory-v1/employee/search) | `directory:employee:search` 和 `directory:employee.base.name.name:read`。已有员工基础信息读取权限可覆盖姓名字段 |
| 首次私聊 | [POST /im/v1/messages](https://open.feishu.cn/document/server-docs/im-v1/message/create) | `im:message:send_as_bot` 或已有 `im:message`。收件人应在应用可用范围内 |
| 合并转发和消息核验 | [GET /im/v1/messages/:message_id](https://open.feishu.cn/document/server-docs/im-v1/message/get) 和 [GET /im/v1/messages](https://open.feishu.cn/document/server-docs/im-v1/message/list) | `im:message:readonly` 或已有 `im:message`。群聊另需 `im:message.group_msg`，机器人须在群中 |
| 查询已读人数 | [GET /im/v1/messages/:message_id/read_users](https://open.feishu.cn/document/server-docs/im-v1/message/read_users) | 上述消息读取权限已覆盖。限当前机器人在 7 天内发出的消息 |

**首次私聊**　在控制台选择「添加渠道 → 飞书 → 私聊 → 按名称」。输入完整姓名，核对人员 Open ID 后保存，在渠道卡片单独开启外发。搜索只取姓名和 Open ID。名称模糊匹配、同名未确认、无权限或结果不完整时，按姓名发起的私聊不会自动选择人员。仅当有明确人员标识才能区分同名者。外发授权绑定到人，修改显示名不会改变收件人。

首次联系使用 `receive_id_type=open_id`。查询和保存不发送探测消息。新联系人暂用 `ou_` 定位，取得真实[单聊会话 ID](https://open.feishu.cn/document/group/faq) 后，回执、回信和补拉使用 `oc_`，对端 `peerId` 保留 `ou_`。渠道标识和原控制台链接不变。若有按会话 ID 收录的私聊尚未确认对端，为避免绕过原授权，暂不向只有 `ou_` 的联系人首次外发。收到这些私聊对端的消息后可核对绑定。已有明确私聊记录时沿用原会话。应用不能用未授权的联系人替代已收录目标。

**合并转发**　实时推送和引用读取按 `upper_message_id` 还原嵌套引用，保留发言人、时间和文本。非文本子消息显示类型，已撤回内容显示占位。已绑定且有会话 ID 的渠道约每 30 秒检查一次近期历史，补拉漏推的合并转发和暂缺的明细。补齐内容不会重新交办已处理的消息。

**投递查询**　打开飞书渠道会话，展开「最近 20 条外发回执」，对有消息 ID 的记录点「查询状态」。控制台核对消息 ID 和会话，另行查询已读人数。普通消息没有[批量消息进度](https://open.feishu.cn/document/server-docs/im-v1/batch_message/get_progress)。飞书已受理、消息已撤回、暂无已读记录和已读信息不可用分别展示。首次私聊只有消息 ID 时，已有回执核对流程可异步查询消息并确认单聊。超时未取得消息 ID 时保留未知结果，不自动重发。

<details>
<summary>用 lark-cli 预览飞书请求</summary>

以下示例均使用虚构标识和 `--dry-run`，只打印请求。搜索下一页时把 `page_response.page_token` 放入 `page_request.page_token`。历史和已读查询使用查询参数 `page_token`。上述接口的文档频率上限为每分钟 1000 次、每秒 50 次，发送消息还受同一会话限流约束。

```sh
lark-cli api POST /open-apis/directory/v1/employees/search --as bot --dry-run \
  --params '{"employee_id_type":"open_id"}' \
  --data '{"query":"示例姓名","page_request":{"page_size":100},"required_fields":["base_info.employee_id","base_info.name.name"]}'
lark-cli api POST /open-apis/im/v1/messages --as bot --dry-run \
  --params '{"receive_id_type":"open_id"}' \
  --data '{"receive_id":"ou_example","msg_type":"text","content":"{\"text\":\"示例消息\"}"}'
lark-cli api GET /open-apis/im/v1/messages/om_example --as bot --dry-run
lark-cli api GET /open-apis/im/v1/messages --as bot --dry-run \
  --params '{"container_id_type":"chat","container_id":"oc_example","page_size":50}'
lark-cli api GET /open-apis/im/v1/messages/om_example/read_users --as bot --dry-run \
  --params '{"user_id_type":"open_id","page_size":100}'
```

</details>

### Feishu message resources

For images and files sent by users, CC Bot downloads the resource through Feishu's `GET /im/v1/messages/:message_id/resources/:file_key` API. The Feishu application must have a published version with resource access (`im:resource`) and a message-read scope (`im:message` or `im:message:readonly`) in addition to the event subscription scope used to receive private messages. The narrower receive-event scope alone can deliver the message while still denying resource downloads. When Feishu rejects a resource request, the stored attachment receipt preserves the HTTP/API error detail for diagnosis.

### Feishu images, files and media resources

Feishu user messages can contain `image_key` (image) or `file_key` (file, audio, or video). CC Bot keeps the attachment type and filename from the message, then downloads user-sent resources with:

`GET /open-apis/im/v1/messages/:message_id/resources/:file_key?type=image|file`

Use `type=image` for `image_key`; use `type=file` for `file_key`, including Feishu files, audio and video. This is the message-resource API, not the Drive `file_token` download API. The application must enable the bot and have the published message/resource permissions required by the tenant, including the `im:resource` scope for resource access, plus `im:message` or `im:message:readonly` to read the private message. A receive-event permission alone can deliver the message while still denying its image or file resource.

The same adapter supports outbound Feishu files: it uploads with `POST /open-apis/im/v1/files`, then sends the returned `file_key` as a `file` message. Images use the corresponding image upload and `image` message flow.

## 统一接入指导

本文档保留运行时渠道参考；新增渠道应先遵守 [渠道接入指导](https://github.com/zzusp/cc-bot/blob/main/docs/channel-integration-guide.md) 中的单渠道单会话模型和验收清单。
