<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/02-campaign/readme-dark.svg" />
    <img src="assets/brand/02-campaign/readme-light.svg" alt="CC Bot · 照常办公，多一位数字同事。" width="960" />
  </picture>
</h1>

<p align="center">基于 Claude Agent SDK · 开源 · 本地或云端自托管</p>

<p align="center">
  <a href="https://zzusp.github.io/cc-bot/">官网</a> ·
  <a href="https://zzusp.github.io/cc-bot/guide/getting-started.html">快速开始</a> ·
  <a href="https://zzusp.github.io/cc-bot/guide/usage.html">使用手册</a> ·
  <a href="https://zzusp.github.io/cc-bot/guide/models.html">模型配置</a>
</p>

CC Bot 是一个可以融入团队日常工作的 AI Agent。接入钉钉、飞书等已有沟通渠道后，同事照常在群聊或私聊中交代工作，无需切换软件或学习新的操作流程。它不只是回复消息，还能理解需求、组织协作、执行任务、主动跟进，直到有明确的结果。

## 核心能力

| 能力 | 工作中意味着什么 |
| --- | --- |
| 多渠道协作 | 钉钉、飞书、Web 可以组合使用。同一件事从群里开始、私聊补齐材料，再回到合适的会话交付。 |
| 自主思考与决策 | 结合身份、工作设定、记忆、上下文和原始证据判断真实需求。对明确的要求也可以分析背后的业务原因、影响和更好的方案。 |
| 多 Agent 协作 | Lead 按任务需要组织 Think、Review、独立团队成员、子 Agent 或 Workflow，利用并行能力完成复杂工作。 |
| 主动推进 | 遇到阻塞会主动寻找负责人或使用配置的兜底渠道；收到新信息、检查时间到期时，继续原任务。 |
| 持续任务与复核 | 每个事项有自己的 Thread、任务记录和工作区。Lead 组织工作并负责结果，独立 Review 检查对外草稿；实际渠道发送回执可追溯。 |
| 灵活定时 | 支持单次、固定间隔和指定时区的 Cron，按实际需要修改、停用或恢复计划。 |
| 记忆与 Skills | 从日常工作保留经证据核实、可长期复用的知识和经验；按需使用实例已安装的 Skills。 |
| 可观测、自托管 | Web 控制台查看 Router、任务会话、TASK.md、定时计划、记忆与渠道，配置模型与 Bot 设定。 |

## 它如何工作

例如，你在项目群交代：“核对新版能不能验收。”

1. Router 理解这条消息与现有事项的关系，能直接回答的问题直接答；需要执行的工作交给原任务的 Lead，或创建新任务。
2. Lead 综合现有证据，按需请 Think 分析验收目标、组织团队并行检查。缺材料时，通过合适的渠道主动找负责人。
3. 收到补充信息后，仍由原 Lead 继续，而不是重新开始。需要对外说明进展或结果时，Lead 起草并交 Review 独立复核。
4. Router 将确定的消息发送给目标会话，记录实际发送结果。未完成的工作保留在原任务，按需要继续跟进。

### 一个任务，一个负责人

```mermaid
flowchart LR
    C["钉钉 / 飞书 / Web"] <-->|收发消息| R["Router<br/>常驻会话"]
    R <-->|任务与回复| L["Lead<br/>原任务负责人"]
    subgraph T["任务 Thread"]
        L <-->|思考与建议| TH["Think"]
        L <-->|独立审核| RV["Review"]
        L <-->|原生跨会话通信| TM["动态 Team 成员"]
        L -->|按需使用| SW["子 Agent / Workflow"]
    end
    L --- D["TASK.md · 工作区 · 任务账本"]
    R --- K["共享记忆 · 联系人 · Skills"]
    L --- K
```

- **Router**：负责消息理解、任务路由、直接答复及对外投递。
- **Lead**：对完整事项的目标、推进和交付负责，决定如何分析、执行、协作或等待。
- **Think**：按需深入理解意图背后的原因、影响、替代方案和取舍，提供证据与建议，不代替 Lead 决策。
- **Review**：独立核对待审稿的事实、依据和受众，指出问题而不接管任务；Lead 决定如何修订。
- **Team**：Lead 可动态创建独立 Claude 会话，通过原生 `SendMessage` 持续交流、追问和汇总结果。同一轮可沿用成员会话。子 Agent 更适合边界清晰的独立子任务，Workflow 适合多阶段并行工作。

各角色拥有明确职责，按实际需要协作，不以固定业务流程替代模型的判断。程序负责会话、输入输出、任务持久化与真实回执记录。原生会话通信是异步的；内部消息成功送交不等于外部渠道已送达。预计完成、下次汇报和内部检查时间分别记录，等待外部回复不会自动改变已向同事作出的时间承诺。

[了解任务与团队协作](https://zzusp.github.io/cc-bot/guide/usage.html#team-collaboration) · [查看开发原则](AGENTS.md)

## 快速开始

准备 Git、Node.js 24、npm，以及可用的模型账号或 API 凭据。

```sh
git clone https://github.com/zzusp/cc-bot.git
cd cc-bot
npm ci
npx --yes pnpm@11.25.0 --dir packages/web-console install --frozen-lockfile
npx --yes pnpm@11.25.0 --dir packages/web-console build
```

按[模型配置](https://zzusp.github.io/cc-bot/guide/models.html)提供模型凭据，并设置独立的 `CC_BOT_CONSOLE_TOKEN`。对于已配置的 API 模型，可先运行 `npm run probe -- "Reply with CC Bot ready."` 验证连接。

```sh
npm start
```

打开 **http://127.0.0.1:8040**，用控制台令牌登录。先试一件不需要外发的小任务，再接业务渠道。也可以用 Docker 部署到自己的服务器；见[安装与部署](https://zzusp.github.io/cc-bot/guide/deployment.html)。

### 配置自己的模型

支持 Claude Messages 及兼容模型服务、通过私有网关使用 OpenAI Chat Completions，以及独立的 Codex OAuth 和官方 Sign in with ChatGPT 订阅路由。Router、Lead、Review 可分别配置模型及推理档位，Think 沿用 Lead。授权和可用模型以账号实际资格为准，模型调用仍由 Claude Agent SDK 管理。

[模型与配置](https://zzusp.github.io/cc-bot/guide/models.html) · [Codex OAuth / ChatGPT 订阅](docs/chatgpt-subscription.md) · [OpenAI Chat Completions 网关](docs/openai-chat-gateway.md)

### 给数字同事做个入职培训

介绍公司、项目、团队分工、常用资料和日常协作方式，不用让它每次接到任务都从头了解。

| 配置 | 作用 |
| --- | --- |
| [Bot 设定](https://zzusp.github.io/cc-bot/guide/usage.html#bot-settings) | 告知身份、职责和长期工作方式。 |
| [先认识联系人](https://zzusp.github.io/cc-bot/guide/usage.html#contacts) | 让 Bot 知道不同工作该找谁。 |
| [渠道配置](https://zzusp.github.io/cc-bot/guide/channels.html#channel-setup) | 接入需要的群聊、私聊和 Web。 |
| [兜底渠道](https://zzusp.github.io/cc-bot/guide/channels.html#assistance-fallback) | 配置需要协助或报告问题时可用的目的地。 |
| [定时、记忆与 Skills](https://zzusp.github.io/cc-bot/guide/automation.html) | 安排持续工作，查看已保存的知识和已安装技能。 |

[入职培训示例](https://zzusp.github.io/cc-bot/guide/usage.html#bot-onboarding)

## 开发与参考

```sh
npm run check
npm run build
npm test
```

默认测试使用独立环境和本地模型、渠道测试数据，不调用付费模型，也不声称真实业务渠道通过验收。真实模型及独立验收方法见[验证手册](docs/independent-uat.md)。

- [模型请求与原生会话通信](docs/MODEL-REQUEST-BODY.md)
- [账本、任务恢复与定时任务](docs/ledger.md) · [定时任务 CLI](docs/schedule-operator.md)
- [渠道适配及回执](docs/channels.md) · [Web 控制台](docs/console.md)
- [知识与复盘](docs/knowledge.md) · [存储布局](docs/storage-layout.md)
- [品牌资源与使用说明](docs/brand.md)

任务、文件与配置由自己的实例管理；在线模型请求会发往配置的模型服务。工作目录不等于安全沙箱，运行环境和授权范围由部署者管理。详见[数据和权限](https://zzusp.github.io/cc-bot/guide/security.html)。

## License

[MIT](LICENSE)

## 渠道接入

渠道实现、单会话绑定、钉钉配置、收发回执、恢复和新适配器验收，见 [渠道接入指导](https://github.com/zzusp/cc-bot/blob/main/docs/channel-integration-guide.md)。
