# 修复后实测

在 65cd449 上叠加本次 runtime.ts、SDK 测试和真实模型测试变更。Windows Node 24，Claude Agent SDK 0.3.341，真实模型配置名 claude-sonnet-5，合成数据，工具关闭。重新启动 SDK 时只恢复同一会话，不重新提供任务内容。

node --test test/live/compact.ts 四项通过。手动各输入 12 条归档记录，自动各输入 1910 条。表中用量来自 SDK compact_boundary，摘要长度来自 PostCompact。

| 角色 | 触发 | 压缩前 tokens | 压缩后 tokens | 摘要字符 |
|---|---|---:|---:|---:|
| Router | manual | 9798 | 939 | 1923 |
| Lead | manual | 10374 | 1214 | 3023 |
| Router | auto | 91412 | 951 | 1624 |
| Lead | auto | 91991 | 1218 | 2691 |

四份摘要和恢复回答均未出现归档任务的过期引用。Router 保留两项任务各自的来源、承诺时间、私聊与禁止发布限制，并标识未知送达。Lead 保留原目标、范围纠正、验收条件、已验证回执、未知操作、失败路线及原因、下一步、审核退回和当前地址。未验证真实投递与工具副作用。

调试时仅比较窗口估算不足以确认已压缩。最终测试要求 SDK 实际报告对应触发类型。npm run build、独立测试文件严格类型检查和两个相关离线 SDK 测试通过。
