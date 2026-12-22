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

## ChatGPT 订阅

支持官方 [Sign in with ChatGPT](https://developers.openai.com/siwc/token-sharing-open-source)：符合条件的 ChatGPT 账号可以授权使用订阅额度，不必配置 API Key。

本机部署时，在「模型与 API」选择 Continue with ChatGPT，打开浏览器完成授权。连接后读取账号可用模型，在「模型分工」为 Router、Lead、Review 各自选择需要的模型。用量由 [ChatGPT 设置](https://chatgpt.com/settings/usage) 管理。

云端自托管需要在本机完成授权后安全迁移凭据；运行实例保留自己的 host ID。详见 [部署指引](https://github.com/zzusp/cc-bot/blob/main/docs/chatgpt-subscription.md)。原有 Claude 和 API Key 路由继续可用。

在 ChatGPT 订阅区域可独立设置 HTTP、HTTPS 或 SOCKS5 网络代理。账号授权换取和刷新凭据、模型列表、推理和 token 统计统一使用此代理；其他模型和渠道不受影响。留空直连，浏览器登录仍沿用浏览器的网络设置。
