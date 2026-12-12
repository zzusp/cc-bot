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

「收件箱交接」保留首次交接的时间；「Router 实际出队」的时长从本次被收件箱选中开始。重启或暂时失败后再次处理，不把间隔算进本次队列等待。「入库至确认送达」仍使用原入库和真实送达记录，包含中途等待，不和单次阶段耗时相加。

现阶段的测试验证独立 HTTP 看板、分页协议和 SDK 事件投影；实际 UAT 采样、源请求指标和端到端送达由运行时接线时核对。

同一模型响应的开始、首个内容增量、累计输出用量和结束共用一个 SDK 响应编号。两段流式耗时用应用观察到 SDK 事件的单调时钟计算，分别为开始到首个内容增量、开始到结束，不能相加；它们不含消息排队，也不是 HTTP 发出或响应头时点。SDK 提供的 TTFT 仍单独标为 SDK 时长，未提供就不填。输入、缓存读写与累计输出仅显示服务商送来的计数；不把未知值估算为零，不把多条累计输出相加。

服务启用看板时，新事件的可展示字段写进安装数据目录内的 console.sqlite，最多保留最近 2,000 条。服务重启后仍可查看；近期最多读取 50 条，展开较早事件才按 ID 定位游标，以索引读取下一页。数据库不复制原始消息、模型正文、工具参数或会话历史，也不会导入旧系统记录。关闭看板不影响任务账本。
