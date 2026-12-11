# CC Bot 运行看板

看板是应用层的只读诊断界面，不是模型工具。默认监听本机 `127.0.0.1`，端口可由 Host 配置。非回环监听要求提供 `token`，浏览器以用户名 `operator`、该 token 为密码登录。在反向代理后对外提供时使用 HTTPS；不要把 token 写进 URL 或日志。

```ts
import { startConsole, summarizeSdkEvent } from "./console/index.ts";

const console = await startConsole({
  snapshot: () => ({
    roles: currentRoles,
    inbox: currentInboxCounts,
    tasks: recentTasks,
    receipts: recentReceipts,
    events: recentEvents,
  }),
});

for await (const message of session) {
  recentEvents.unshift(...summarizeSdkEvent(message, {
    at: new Date().toISOString(), role, taskId, requestId,
  }));
}
// 关闭 Host 时调用 await console.close()。
```

`snapshot` 中的任务、回执、事件按最新在前提供；一个页面最多显示各 50 条。页面条件请求状态，未变化时服务器返回 304。若 Host 有持久诊断记录，可传 `history(before, limit)`：首个游标是近期最后一条事件的 ID，之后使用该函数返回的 `nextCursor`。只在操作者展开历史时读取，不扫描旧系统日志。

SDK 事件只取已知的动作、状态、调用标识、SDK 时间和流中报告的 token。工具输入输出、模型正文、文件路径和原始 SDK 对象不进入看板；传入的标题、标签和标识应符合操作者的可见范围。应用的入库、排队、Control 交接、执行、真实送达等时间可带同一个 `requestId`，以 `timingSource: "host"` 记录实际采样；供应商未给出或没有测到的数据留空。SDK 回合时长不是从渠道入库到送达的总耗时，压缩水位不从历史累计 token 猜测。SDK 执行结果和渠道回执分别显示；`prepared` 仅登记，只有实际渠道回执才能状态为 `sent`。

现阶段的测试验证独立 HTTP 看板、分页协议和 SDK 事件投影；实际 UAT 采样、源请求指标和端到端送达由运行时接线时核对。
