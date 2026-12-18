# 第三轮 · SDK 重试上限与异常退出

源码 ef140c5，业务代码和已提交测试未改。Windows、Node 24.19.0、官方 SDK 0.3.341，仍用本地模型和渠道模拟。临时探针沿用 test/lead-settlement.test.ts 的 repair 和 restart，保留原终态断言。

- **结构化输出超限通过**。首次执行连续返回 kind 为 bogus 的 StructuredOutput，每次使用不同工具调用 ID。实录 5 次无效输出，work.error 的 label 为 error_max_structured_output_retries。收到缺项提示后才返回 quiet_close。补做一次，最终关闭，没有遗留检查，除原接单回执外零外发。
- **领取后异常退出通过**。主进程关闭账本，独立 Node 子进程打开同一文件，执行到期续办、关联原会话、记录已发送求助、领取第一次补做，直接 process.exit(97)，未调用账本关闭。父进程确认退出码后重开数据库。限额期间两次巡检无模型补做，恢复后原会话补齐等人计划，次数仍为一，同一任务未重复外发。
- 本地并行回归 node --test --test-concurrency=3 test/sdk.test.ts test/sdk-recovery.test.ts test/lead-settlement.test.ts 结束，97/97。该批次启动于第二轮最终调整前，包含当时的 7 个收尾场景，新增场景和终态调整以第二轮末次定向验证为准。

验证了实际 SDK 错误与真实子进程退出。未强杀正在执行外部动作的生产服务，未操作真实旧任务或线上渠道。
