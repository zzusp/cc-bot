# 基线与复现

基于 main 65cd449，未改运行时代码。在 Windows Node 24 上使用 Claude Agent SDK 0.3.341 和本机测试网关的真实模型（配置名 claude-sonnet-5）。使用独立目录、合成任务、禁用工具。用 /compact 触发原生手动压缩，观察 PostCompact 摘要及重开原会话后的回答。

Router 及 Lead 都将 12 条归档历史中的 router-inquiry 引用抄入用户消息章节。Router 只描述保留项，Lead 没有专门的交接范围，均未区分用户原意与宿主封装。Router 能区分两个任务来源、授权纠正、时间及未知送达；Lead 仍知道验收条件、失败原因、回执和审核退回。后几项没有复现丢失，作为保护性验证。未测试实际外部动作。
