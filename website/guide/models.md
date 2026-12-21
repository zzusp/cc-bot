# 模型与配置

## 默认模型

用 `CC_BOT_MODEL` 指定默认模型。凭据走 Claude Agent SDK 支持的启动环境：`ANTHROPIC_API_KEY` 或 `ANTHROPIC_AUTH_TOKEN`。使用兼容服务时，按服务商文档填写 `ANTHROPIC_BASE_URL`；模型 ID 以服务商实际可用列表为准。

```sh
npm run probe -- "Reply with CC Bot ready."
```

收到真实模型回复只证明这次探测链路成功。模型能回文字，不代表该路由支持图片、指定推理深度或相同的工具能力。

## 按角色配置

在控制台的「系统设置 → 模型与 API」查看路由和模型；可保存的选项取决于实例配置。在「模型分工」为 Router、Lead、Reviewer 和按需使用的 Control 挑选模型。界面提示重启时，在合适的时机正常重启。环境变量提供的凭据不会在网页上显示正文。

**Control 不是每个任务的固定成员。** 这里的 Control 配置给 Router 按需启动的独立查证会话使用。Lead 在任务内调用的只读查证助手沿用 Lead 模型，不读这项配置。

使用 OpenAI Chat Completions 一类端点时，不要把地址直接填到 Claude Messages 客户端。[项目 README 的模型桥接说明](https://github.com/zzusp/cc-bot#openai-chat-completions-through-a-local-gateway)说明了私有兼容网关的配置。
