# 快速开始

先在本机跑通模型和 Web，不急着接业务群。官网是手册，不是控制台；下文的浏览器操作都在你运行的实例中完成。

## 1. 准备

安装 Git、Node.js 24 和 npm。准备可用的模型账号或 API 凭据。本节以 Claude Messages API 路由为例；使用 Codex OAuth 或 ChatGPT 订阅时，启动控制台后按[模型与配置](/guide/models#oauth)授权并选择模型。使用 API 模型时，通过启动进程的环境或你的密钥管理服务提供 `ANTHROPIC_API_KEY` 或 `ANTHROPIC_AUTH_TOKEN`，用 `CC_BOT_MODEL` 指定模型 ID。不要把凭据写到仓库、URL 或任务记录。

## 2. 获取代码并构建 Web

```sh
git clone https://github.com/zzusp/cc-bot.git
cd cc-bot
npm ci
npx --yes pnpm@11.25.0 --dir packages/web-console install --frozen-lockfile
npx --yes pnpm@11.25.0 --dir packages/web-console build
```

应用使用官方 Claude Agent SDK。需要使用浏览器工具时，再按你的安装环境准备浏览器；源码目录只是工作路径，并不是沙箱。

## 3. 验证模型并启动

在进程环境中额外设置一条独立、随机的 `CC_BOT_CONSOLE_TOKEN`，作为控制台的登录令牌。已有 API 模型时，可以先探测：

```sh
npm run probe -- "Reply with CC Bot ready."
```

探测会调用模型，可能计费；它不会验证控制台或渠道送达。启动服务：

```sh
npm start
```

若准备通过控制台授权 OAuth，先启动服务并完成模型配置，再运行上述探测命令。浏览器打开 `http://127.0.0.1:8040`，按登录提示使用上述令牌。看到旧的只读诊断页时，先确认 Web 已成功构建，再正常重启。

## 4. 试一件小事

在「与 Bot 对话」发一条不需要外发或改文件的任务，例如：“把这段会议记录整理成三条待办，缺失的负责人不要猜。”先核对回复，再到「任务」或「Router」查看处理记录。确认本机可用后，再决定要不要[接入渠道](/guide/channels)。

## 5. 带 Bot 认识团队

第一件小事跑通后，可以给 Bot 做个[简短的入职培训](/guide/usage#bot-onboarding)：介绍公司、项目、团队分工和日常协作方式，再试一件贴近实际的任务。

下一步：[任务与会话](/guide/usage) · [模型与配置](/guide/models) · [部署与升级](/guide/deployment)。
