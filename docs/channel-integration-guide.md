# 渠道接入指导：一个渠道对应一个会话

本文以当前钉钉 DWS 渠道实现为准，定义 CC Bot 的渠道接入边界、消息生命周期和实现要求。

## 1. 核心模型

CC Bot 把“渠道”和“会话”分开理解：

- **渠道（channel）**：CC Bot 内部稳定的接入标识，例如 dingtalk-dev。
- **会话（conversation）**：平台上的一个具体群聊或一个具体私聊。
- **一个渠道只绑定一个会话**：一个渠道不能同时代表多个群聊，也不能把群聊和私聊混在一起。
- **一个渠道下只有一个会话上下文**：收件、发件、历史补拉、回执、附件和引用都必须带同一个 channel + conversationId。
- **不同会话必须使用不同渠道标识**：即使它们使用同一个钉钉账号，也不能共用一个渠道记录。

平台适配器可以在进程内部管理多个订阅，但对 CC Bot 的上层模型仍要暴露为多个独立的“渠道—会话”绑定。这样任务、收件箱、投递回执和审计记录不会跨会话混淆。

## 2. 不变量

接入实现必须保持以下不变量：

1. 收到消息后，永远保留 channel、conversationId、messageId。
2. 回复、文件发送、历史补拉和回执查询只能使用同一 channel + conversationId。
3. 回复哪条消息，由 replyTo 的精确 messageId 决定，不追溯到任务最初消息。
4. @ 谁由 Router/Lead 明确提供的 mentions 决定，渠道适配器不能根据引用消息的发送人自动补 @。
5. 同一个平台账号可以被多个 Agent 使用，但只能根据本实例自己的投递账本判断“这是本实例发出的消息”。
6. 实时事件和历史补拉使用同一套去重键，不能因为来源不同而重复交办。
7. 渠道发送失败只记录真实失败或未知状态，不私自切换到另一个会话。
8. 删除渠道配置不删除会话历史、任务、收件箱和投递回执。

## 3. 标准数据结构

渠道适配器实现 src/channels/types.ts 中的 ChannelAdapter 接口。

### 3.1 会话地址

    type Destination = {
      channel: string;
      conversationId: string;
    };

conversationId 必须是平台能稳定识别的会话 ID。不要用会话名称作为运行时主键；名称只用于展示或首次解析。

### 3.2 入站消息

    type InboundMessage = Destination & {
      messageId: string;
      senderId: string;
      senderName?: string;
      text: string;
      occurredAt: number;
      revision: string;
      kind: "message" | "recall" | "reaction";
      privateConversation?: true;
      replyTo?: string;
      replyToConversationId?: string;
      mentions?: string[];
      attachments?: Attachment[];
      origin?: "live" | "history";
      own?: true;
      fromChannelAccount?: true;
      verifiedInbound?: true;
    };

同一平台的群聊和私聊都要转换成这个结构。平台字段应在适配器内部归一化，不要把供应商原始 payload 直接交给 Router。

### 3.3 出站意图和回执

出站意图至少包含 channel、conversationId、id、text，可选 replyTo、mentions 和 file。

回执状态：

- sent：平台返回了可核对的消息 ID。
- pending：平台已接受请求，但还没有最终消息 ID。
- unknown：发送结果或回执查询不完整，不能推断已送达或未送达。
- failed：平台明确拒绝或传输明确失败。
- recalled：已确认撤回。
- recall-unknown：撤回结果不能确认。

## 4. 入站生命周期

一个渠道会话的入站流程如下：

    平台事件或回调
      -> 渠道适配器归一化 InboundMessage
      -> ChannelGateway.receive()
      -> ChannelStore 写入 channel_inbox
      -> Router 从 nextBatch() 读取
      -> Router/Lead 处理
      -> 成功接手后 acknowledge(sequence)

适配器负责连接平台、归一化消息、提取发送者/引用/@/撤回/附件、提供历史查询和回执查询。适配器不负责判断是否回复、关联哪个任务、选择哪个 Agent 或改变目标会话。

消息去重至少使用：

    channel + conversationId + messageId + kind + revision

同一消息可能同时来自实时流和历史补拉。只要消息身份和版本一致，就只能进入 Router 一次。

## 5. 当前钉钉接入

当前实现通过官方 DWS CLI 接入钉钉。

### 5.1 运行前提

- 使用官方 dws CLI。
- 使用一个专用、可持久化的 DWS 配置目录。
- CC_DINGTALK_SELF_ID 是当前发送账号的 openDingTalkId。
- 多实例切换时不要共用另一个 Agent 的 DWS home。
- DWS token、加密状态和密钥属于运行凭据，不能写入文档、日志或 PR。

常用环境变量：

    CC_DINGTALK_SELF_ID=<当前账号的 openDingTalkId>
    CC_DINGTALK_BINARY=dws
    CC_DINGTALK_PROFILE=<可选的 DWS profile>
    CC_DINGTALK_SUBSCRIPTIONS=<JSON 数组>
    DWS_CONFIG_DIR=<持久化的 DWS 配置目录>

### 5.2 每个订阅只描述一个会话

推荐使用精确会话 ID：

    [
      {
        "kind": "group",
        "conversationId": "cid-group-dev"
      },
      {
        "kind": "direct",
        "conversationId": "cid-private-triss",
        "peerId": "user-open-id-triss"
      }
    ]

- kind=group 表示一个群聊。
- kind=direct 表示一个私聊，必须同时保留 peerId。
- 不要把多个会话塞进同一个渠道对象。
- all-group 和 all-direct 是 DWS 的底层订阅能力，不适合作为 CC Bot 的业务渠道；需要明确会话时应使用 scoped subscription。

钉钉适配器内部可以一次启动多个 scoped subscription，但每个 subscription 都必须映射成独立的会话地址和独立的渠道记录。

### 5.3 Web 控制台新增钉钉渠道

控制台路径：

    渠道 -> 添加渠道 -> 钉钉

填写：

| 字段 | 要求 |
| --- | --- |
| 渠道标识 | 稳定、唯一；建议使用小写字母、数字、点、短横线或下划线 |
| 会话类型 | 群聊或私聊 |
| 目标类型 | ID 或名称 |
| 目标 | 平台会话 ID，或精确名称 |
| 展示名称 | 仅用于界面展示，可后续修改 |
| 外发授权 | 新增渠道默认为仅接收，需单独授权后才允许外发 |

按名称添加时，适配器必须完成精确且唯一的解析：

- 结果不完整时不能选第一个结果。
- 找到多个同名对象时必须报歧义。
- 找不到精确对象时不能用近似名称替代。
- 解析成功后保存稳定会话 ID，后续运行不依赖名称。

新增渠道采用原子保存。平台查询失败或文件写入失败时，不能改变当前运行中的订阅集合。

### 5.4 钉钉实时监听

每个 scoped subscription 对应一个监听目标：

    await ding.listen(
      { kind: "group", conversationId: "cid-group-dev" },
      message => gateway.receive(message),
      {
        recover: () => gateway.catchUp("dingtalk", "cid-group-dev", initialFrom),
        onDisconnect: reportDisconnect,
        onRecoveryError: reportRecoveryError,
        signal
      }
    );

私聊只需把订阅换成：

    { kind: "direct", conversationId: "cid-private-triss", peerId: "user-open-id-triss" }

当前运行时对 DWS 的访问遵循以下顺序：

1. 所有监听器通过同一 DWS 进程/总线访问。
2. 监听器按顺序启动。
3. 前一个监听器报告 ready 后，才启动下一个。
4. 断线后由适配器重连。
5. 重连或暂停恢复时，从会话自己的历史游标补拉。
6. 实时和历史消息回到同一个 ChannelGateway.receive() 入口去重。

不要为每个会话单独启动一套 DWS 调用进程，也不要让一个会话的恢复游标覆盖另一个会话。

## 6. 钉钉消息归一化规则

### 6.1 群聊和私聊

- 群聊事件的 privateConversation 缺省。
- 私聊事件设置 privateConversation=true。
- 两种消息都必须保留 conversationId。
- 私聊额外保留对端 peerId，用于私聊外发和收件人核对。

### 6.2 引用与 @

- 解析钉钉原始引用得到 replyTo。
- 引用消息不改变当前消息的发送者、接收会话或正文优先级。
- 出站引用只使用 Lead/Router 指定的目标消息。
- 渠道适配器不得根据引用消息的发送人自动添加 @。
- mentions 必须由上层明确指定的钉钉用户 ID 去重后再发送。

### 6.3 自己发送的消息

钉钉同一账号可能被多个 Agent 使用，DWS 的发送标记不能直接证明“这是当前实例发送的”。

当前实现按以下证据识别自发消息：

1. 优先匹配本实例投递账本中的平台消息 ID。
2. 缺少消息 ID 时，只在同会话、同引用、发送时间窗口和正文都吻合时做关联。
3. 需要时读取原始消息核对发送者和引用。
4. 证据不完整时暂存，不能直接交给 Router。
5. 确认是本实例发送的消息后标记 own 并从业务交办中排除。
6. 同账号其他 Agent 发出的消息不能据此排除。

## 7. 出站发送

Gateway 始终要求调用方提供完整目标：

    await gateway.send({
      id: "reply-operation-id",
      channel: "dingtalk",
      conversationId: "cid-private-triss",
      text: "补验结果已确认。",
      replyTo: "msg-source-123",
      mentions: ["user-open-id-triss"]
    });

发送规则：

- conversationId 必须是当前渠道绑定的唯一会话。
- replyTo 找不到时发送正文，但不切换会话。
- @ 列表为空时不自动 @。
- 平台返回消息 ID 后才记为 sent。
- 只有 processing/accepted 等中间状态时记为 pending。
- 平台没有最终回执时记为 unknown。
- 发送异常只记录失败或未知，不能重试到另一个群或私聊。
- 相同 id 的发送再次到达时复用原回执，不能创建第二条发送。

### 7.1 外发授权

接入和外发是两件事：

- 通过 Web 控制台新建的钉钉渠道默认为仅接收；部署配置中已有的订阅保持其原有外发授权。
- 只有显式开启该会话的外发授权后，才允许 send。
- 外发授权按会话保存，不是整个钉钉账号全局授权。
- 取消授权后，仍可继续接收该会话消息。
- 外发授权失败或结果未知时，先核对渠道配置和回执，不要切换目标或重复提交。

### 7.2 撤回

只有在回执明确为 sent 且有平台消息 ID 时才执行撤回：

- 成功撤回记为 recalled。
- 结果不确定记为 recall-unknown。
- 找不到原消息或不支持撤回时不伪造成功。
- 不要为了纠正正文自动撤回其他人的消息。

## 8. 历史补拉、暂停与恢复

暂停只停止把新消息交给 Router，不删除渠道数据。

    node src/operators/channels.ts status dingtalk
    node src/operators/channels.ts pause dingtalk
    node src/operators/channels.ts resume dingtalk

恢复时：

1. 读取每个会话自己的恢复游标。
2. 从游标到当前时间执行历史补拉。
3. 通过同一个 receive() 入口写入。
4. 使用相同去重键过滤已收到的实时事件。
5. 历史补拉失败时保留失败记录并报告。
6. 每个会话的补拉失败不能覆盖其他会话的状态。

跨实例切换时，使用确定的 UTC 交接时刻。交接必须先停止旧实例接收该会话，再核对交接边界和投递回执，最后启动新实例补拉。不要只按时间段盲目重放，也不要共享两个实例的收件箱或投递账本。

## 9. 附件和文件

附件也是会话级数据，资源定位至少包含：

    channel + conversationId + messageId + attachmentId

适配器应：

- 在入站消息中记录附件 ID、类型和文件名。
- 图片、文件、音频、视频分别保留类型。
- 需要时通过平台 API 下载原始资源。
- 保存下载成功、下载失败或存储失败的回执。
- 下载失败不能让整条文本消息丢失。
- 引用消息有附件时，只有在明确包含引用内容时才读取引用附件。
- 不能使用另一个会话的同名附件替代当前附件。

## 10. 新渠道适配器实现清单

新增渠道适配器应实现 ChannelAdapter：

- [ ] id 稳定且唯一。
- [ ] 每个已注册渠道记录只绑定一个 conversationId。
- [ ] 入站消息统一转换为 InboundMessage。
- [ ] 实时事件和历史补拉使用相同去重键。
- [ ] 提供 history 时支持按会话和时间范围查询。
- [ ] 平台有回执时实现 status，没有就保留 pending/unknown。
- [ ] 发送支持引用时保留精确 replyTo。
- [ ] @ 使用上层提供的精确 ID，不自动推断。
- [ ] 明确实现群聊和私聊的 privateConversation。
- [ ] 自发消息识别基于本实例账本，不依赖平台笼统的 AI/DWS 标记。
- [ ] 附件下载和文本消息相互独立。
- [ ] 暂停、恢复和断线重连不跨会话共享游标。
- [ ] 发送失败不自动切换会话。
- [ ] 单元测试覆盖实时/历史重复、断线恢复、自发消息、引用、附件和回执状态。

## 11. 接入验收清单

### 配置

- [ ] 每个渠道标识唯一。
- [ ] 每个渠道只对应一个群聊或私聊。
- [ ] 会话 ID 已通过平台 API 核对。
- [ ] 私聊已保存对端 ID。
- [ ] 新渠道默认接收，不默认外发。
- [ ] DWS 配置目录可持久化且与其他 Agent 隔离。

### 入站

- [ ] 群聊消息能进入 Router。
- [ ] 私聊消息能进入 Router。
- [ ] 同一条消息实时和补拉只处理一次。
- [ ] 自己发出的消息不会再次交办。
- [ ] 其他 Agent 使用同账号发出的消息仍能正常接收。
- [ ] 引用消息和发送者信息没有错配。
- [ ] 图片和文件消息可记录并按需下载。

### 出站

- [ ] 回复发送到目标渠道绑定的同一会话。
- [ ] 引用的是实际回复的消息。
- [ ] @ 对象由上层明确指定且没有重复。
- [ ] 回执状态与平台真实结果一致。
- [ ] 失败不会改发其他会话。
- [ ] 撤回只针对本实例已确认发送的消息。

### 恢复

- [ ] 暂停期间消息仍保存在渠道账本。
- [ ] 恢复后只补拉目标会话。
- [ ] 断线重连不会产生重复交办。
- [ ] 恢复失败有明确状态和可核对证据。
- [ ] 交接边界已按消息 ID 和回执核对。


## Contact lookup

The shared channel operator (`node src/operators/channels.ts list`, `node src/operators/channels.ts lookup <channel-id> <person-name> [provider-recipient-id]`) queries the running Bot instance through local IPC. Set `CC_BOT_DATA_DIR` to the instance data directory when calling externally. A channel extension provides lookup by implementing the existing `ChannelAdapter.resolveDirectAssistanceRecipient` method. Provider-specific authentication and lookup stay within the adapter; the result is the actual resolved address or lookup status, not a contact-profile guess.
