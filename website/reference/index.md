# 参考资料

## 常用环境变量

| 配置 | 作用 |
| --- | --- |
| `CC_BOT_MODEL` | 默认模型 ID。 |
| `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` | 按提供方要求选择的模型凭据。 |
| `ANTHROPIC_BASE_URL` | 需要时指定兼容的模型服务地址。 |
| `CC_BOT_CONSOLE_HOST` / `CC_BOT_CONSOLE_PORT` | 控制台监听，默认 `127.0.0.1:8040`。 |
| `CC_BOT_CONSOLE_TOKEN` | 实例控制台访问令牌；非回环监听必须提供。 |
| `CC_BOT_DATA_DIR` / `CC_BOT_WORKSPACE` | 实例数据根与任务工作区。 |

## 常见问题

- **看到了只读诊断页：** 检查 Web 资源是否构建并位于当前安装目录，见[快速开始](/guide/getting-started)。
- **登录不了：** 确认访问的是你的实例地址，并使用该实例的控制台 token，而不是模型密钥。
- **任务等了很久：** 看预计完成、下次汇报、检查时间、原会话和实际依赖。等待本身不等于错误；外部回信没到，也不能假装已经送达。
- **渠道发出状态未知：** 先核对原会话和平台回执，不重复发送测试消息。

## 维护者入口

[项目源码](https://github.com/zzusp/cc-bot) · [运行看板](https://github.com/zzusp/cc-bot/blob/main/docs/console.md) · [独立验证](https://github.com/zzusp/cc-bot/blob/main/docs/independent-uat.md) · [模型请求约定](https://github.com/zzusp/cc-bot/blob/main/docs/MODEL-REQUEST-BODY.md) · [品牌资源](https://github.com/zzusp/cc-bot/blob/main/docs/brand.md)。
