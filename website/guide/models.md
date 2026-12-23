# 模型与配置

## 默认模型

用 `CC_BOT_MODEL` 指定默认模型。凭据走 Claude Agent SDK 支持的启动环境：`ANTHROPIC_API_KEY` 或 `ANTHROPIC_AUTH_TOKEN`。使用兼容服务时，按服务商文档填写 `ANTHROPIC_BASE_URL`；模型 ID 以服务商实际可用列表为准。

```sh
npm run probe -- "Reply with CC Bot ready."
```

收到真实模型回复只证明这次探测链路成功。模型能回文字，不代表该路由支持图片、指定推理深度或相同的工具能力。

## 按角色配置

在控制台的「系统设置 → 模型与 API」查看路由和模型；可保存的选项取决于实例配置。在「模型分工」为 Router、Lead 和 Reviewer 挑选模型。界面提示重启时，在合适的时机正常重启。环境变量提供的凭据不会在网页上显示正文。

**Control 不是每个任务的固定成员。** Router 按需启动的独立查证会话沿用 Router 的模型、路由和推理深度，无需另配。Lead 在任务内调用的只读查证助手仍沿用 Lead 模型。Thread 中的固定思考成员 Think 也沿用 Lead 的模型、路由和推理深度，无需另配。

使用 OpenAI Chat Completions 一类端点时，不要把地址直接填到 Claude Messages 客户端。[项目 README 的模型桥接说明](https://github.com/zzusp/cc-bot#openai-chat-completions-through-a-local-gateway)说明了私有兼容网关的配置。

## Codex OAuth 与 ChatGPT 订阅

在「模型与 API」选择 Codex OAuth 登录，远程自托管可使用设备码登录。完成后读取账号的 Codex 模型列表，在「模型分工」为 Router、Lead、Review 选择需要的模型、推理档位，保存并按提示重启。

原有 ChatGPT 登录（官方 Sign in with ChatGPT）继续可用。两种授权使用不同接口，账号和路由独立，不混用凭据。

支持独立 HTTP、HTTPS、SOCKS5 网络代理，授权后端、模型发现与推理共用。留空直连，浏览器登录沿用浏览器自己的网络设置。原有 Claude 与 API Key 路由不受影响。详见[部署指引](https://github.com/zzusp/cc-bot/blob/main/docs/chatgpt-subscription.md)。
