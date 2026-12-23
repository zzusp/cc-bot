# Codex OAuth 与 ChatGPT 订阅模型接入

## Codex OAuth（独立路由）

CC Bot 自己实现 Codex OAuth 登录（PKCE/设备码）、自动刷新和 Codex Responses 模型通信，不依赖 Pi 或 Codex CLI 运行 Agent。与下文的官方 Sign in with ChatGPT 使用不同授权和模型请求入口，凭据不混用。

- 本机：在「模型与 API」点击 Codex OAuth 登录并完成浏览器授权，回调仅监听本机。
- 自托管服务器：选择设备码登录，使用本人账号在 OpenAI 提供的页面确认；也可在数据目录执行 `npm run chatgpt:login -- codex-device`。
- 「获取模型」读取当前账号的 Codex 模型目录。各角色在「模型分工」独立选择路由、模型、推理档位及上下文窗口，按现有流程保存重启。
- 授权交换、刷新、模型列表、HTTP SSE 推理均使用相同的可选独立代理，不更改系统或浏览器网络。Codex token 计数接口由本地估算，实际输入输出及缓存使用量以响应返回为准。
- 退出 Codex 登录清除本机凭据，未确认服务端撤销时如实提示。登录资格和实际模型访问以提供方为准。仅登录自己的授权账号，遵循服务地区和使用规则。

## 原有官方 Sign in with ChatGPT 路由

## 适用范围

使用 OpenAI 的 [开源应用订阅使用接入](https://developers.openai.com/siwc/token-sharing-open-source)，授权自己的 ChatGPT 账号及工作区使用订阅可用的 Responses API 请求。收费或面向其他用户的托管服务需遵循 OpenAI 对远程托管应用的现行提供范围，不替其他用户承担或共用订阅。使用量和账号资格由 OpenAI 决定。

## 本机

1. 启动 CC Bot，在模型与 API 设置中选择 Continue with ChatGPT。也可在相同数据目录下运行 `npm run chatgpt:login`（与命令行授权并行时先停止服务）。
2. 浏览器打开官方授权页面，用户选择自己的账号及订阅权限，回调固定在浏览器本机的 TCP 1455 端口（`127.0.0.1`）。
3. 授权完成后自动发现可用模型。在「模型分工」为 Router、Lead、Review 选择相应路由与模型，保存、按现有机制重启。不同原有 API 路由不会改变。
4. 用 `npm run probe -- "只回答 OK"` 对 Lead 选用的模型进行真实请求验证。连接成功、模型列表可读与推理成功是三件不同的事。
5. 需要其他档位、上下文窗口或输入能力，在模型列表编辑相应模型元数据；具体模型支持的能力以提供方为准。退出登录会使该路由不再能调用模型。

## 独立网络代理

在「模型与 API → ChatGPT 订阅」设置本地代理地址（HTTP、HTTPS 或 SOCKS5），保存后该订阅路由的后续 OAuth 换取/刷新凭据、模型发现、撤销、推理流与 input token 统计请求统一使用此代理；留空为直连。命令行等效为 `npm run chatgpt:login -- proxy <url>`，不传地址清空。只影响 CC Bot 的 ChatGPT 订阅请求，不设置系统代理、浏览器代理、其他模型路由或渠道。浏览器内的 OpenAI 登录页仍遵循浏览器自己的网络配置。使用可信网络代理，并遵守 [OpenAI 支持的地区](https://help.openai.com/zh-hans-cn/articles/7947663-chatgpt-and-openai-api-supported-countries-and-territories)；代理配置本身不改变地区或订阅资格。容器内代理地址需是容器可达的地址。

## 云端自托管

依据 [OpenAI Self-hosted VMs](https://developers.openai.com/siwc/token-sharing-open-source/self-hosted-vms)。远程服务的 127.0.0.1 并不是浏览器所在电脑的 127.0.0.1。不要把回调改为公网地址。

- 在云端实例的数据目录运行 `npm run chatgpt:login -- host`，生成稳定的实例 host ID。
- 在自己的电脑上、独立于现有服务的 CC Bot 数据目录运行 `npm run chatgpt:login`，完成同一账号与工作区的授权。用 `list` 查看连接与模型。
- 停止本地持有该连接的服务，并通过已有受信任的安全通道（如 SSH/SCP）将该独立目录的 `credentials.chatgpt.json` 迁入云端 CC Bot 数据目录。若目标已有连接记录，不要覆盖它；应先保留目标记录并仅迁移所选连接。文件需要为服务运行用户所拥有且仅该用户可读写。保留服务器自己生成的 `chatgpt-host.json`，不要复制本机 host ID。
- 由云端实例负责该连接后续的 token 刷新，不要让其他实例同时使用同一套 refresh token。重新授权、撤销及用户额度由原授权账号管理。
- 启动服务，从模型与 API 设置查看连接，选择角色模型。

Docker/Kubernetes 的数据目录需持久化；凭据文件通过部署者已有的安全传输途径写入该实例数据卷。不要粘贴到聊天、网页表单、GitHub、环境输出或日志里。

## 协议

应用仍由官方 Claude Agent SDK 执行所有会话及工具。本机 loopback HTTP bridge 使用随机内部凭据，账号 OAuth token 只在服务端，按账户路由调用公共 `https://api.openai.com/v1/responses`。Messages 模型请求转换为 Responses 输入、工具 namespace、原生 tool call/result 与流事件；模型实际返回的加密推理片段随 SDK 历史保存和回传。模型输入支持文本、图片及相应文件形式。已有 Agent、SendMessage、StructuredOutput、SDK 会话恢复和压缩由原 SDK 管理。订阅路由使用预加载的本地 SDK 工具，而不调用 Responses 不支持的 hosted tool search。

Responses 订阅接口处于预览阶段；参阅 [当前限制](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations)。本机桥接不要求服务端持久化 Responses 会话或重试模型请求。实际用量、成功/失败、订阅资格以 API 结果为准；不能用 fixture 证明真实账号已获授权。未提供真实账户的 CI 所有 OAuth/模型数据均为本地测试数据。

## 本地文件

- `chatgpt-host.json`：稳定实例 ID（不是凭据）。
- `credentials.chatgpt.json`：独立账号注册、受保护 OAuth tokens 和缓存模型列表；仅服务端读取，随机临时文件原子更新，不提交仓库。
- 既有 `credentials.model-settings.json`：只存各角色的模型路由、模型元数据和已有 API 配置，不复制 ChatGPT OAuth tokens。
