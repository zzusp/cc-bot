# Windows 夹具复验

4b0b8a2 的 Linux 全量和镜像检查通过。Windows 的三个图片场景因正则排除反斜杠而取不到路径，另有一项进程重启测试 5 秒内未观察到检查点。中止并发请求后，夹具还能向旧 SDK 连接返回工具调用，导致额外的夹具错误。

在 4b0b8a2 上仅修改 test/sdk.test.ts。解析实际原生消息的 attachmentInputs，覆盖即时与恢复两种交接，保留 SDK Read 返回图片内容的断言。用现有 hold 保持旧响应未完成直到断开连接。断网容器中 structured、durable、recovery 三项全过。Windows Node 24 本地实跑 Control 重启与五个 Host 重启场景，六项全过，未复现检查点超时，未修改该超时或断言。
