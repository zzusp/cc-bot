# CC Bot

CC Bot is a new application that uses the official Claude Agent SDK as its only agent runtime. Router decides what to do. Control gathers facts for it. Work carries out the assignment. Temporary Review can return a result to the same Work session or pass it back to Router. The channel adapters deliver messages and the ledger records what actually happened.

原生交接时，Lead 随本轮消息收到任务上下文，Review 随送审稿收到原始要求与补充要求。协助到期后，Lead 可查询回复、续办或转请他人。文件只有在声明与审核通过的相对路径、类型都一致时才可交付。详见[模型请求规范](docs/MODEL-REQUEST-BODY.md)。这些变化不需要新的部署参数。

## Run locally

Use Node.js 24.

```sh
npm ci
npm run check
npm test
npm start
```

The default console listens at `http://127.0.0.1:8040`. It's read-only. For remote access, set `CC_BOT_CONSOLE_HOST` and `CC_BOT_CONSOLE_TOKEN`, and put it behind HTTPS.

Set provider credentials using the official SDK environment for your provider, outside the checkout. `CC_BOT_MODEL` selects the model. To test a connection without starting the service, use:

```sh
npm run probe -- "Reply with CC Bot ready."
```

`CC_BOT_DATA_DIR` defaults to `data/`. Use a separate directory per instance. `CC_BOT_WORKSPACE` defaults to that directory's `workspace/`. A working directory is not a security sandbox; run under the intended user or container. CC Bot does not load personal Claude settings by default.

## Optional channels

- **DingTalk:** install the official DWS CLI and configure its account outside CC Bot. Set `CC_DINGTALK_SELF_ID`, optionally `CC_DINGTALK_BINARY` and `CC_DINGTALK_PROFILE`, and set `CC_DINGTALK_SUBSCRIPTIONS` to a JSON array. The supported shapes are shown in [Channel adapters](docs/channels.md).
- **Feishu:** set `CC_FEISHU_APP_ID`, `CC_FEISHU_APP_SECRET`, `CC_FEISHU_VERIFICATION_TOKEN`, and optionally `CC_FEISHU_ENCRYPT_KEY` and `CC_FEISHU_BOT_ID`. Set `CC_FEISHU_WEBHOOK_PORT`, expose `POST /feishu/events` through the intended HTTPS endpoint, and configure that callback in Feishu.
- With neither configured, the service and console start on empty data. They do not contact channels.

The Dockerfile packages the runtime and console. The console listens on container loopback unless explicitly configured. Supply secrets at runtime and mount a fresh data directory writable by the container's `node` user. If using DingTalk, supply the official DWS executable separately. No other Bot's databases, credentials or logs are needed for a fresh install.

Use the [independent UAT runbook](docs/independent-uat.md) for setup, acceptance, and rollback.

## What is checked

The tests use local fixtures for channel transports and model responses. They exercise the real SDK process, native peer messages, Workflow completion, ordered ingress, review and rework, and delivery receipt handling. They do not claim acceptance by a live DingTalk or Feishu tenant.
