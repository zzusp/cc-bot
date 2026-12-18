# 第四轮 · CI 时序复验

基于 d895b5d，测试文件 test/lead-settlement.test.ts 修改后 blob 为 030259e5，业务源码未变。CI 50248630233 的镜像检查通过，两个平台各通过 407 项。

- Linux 的 premature 在断言时已经收到合法等待。观察到提醒发布后，模型可能在下一次读取前就提交了新决定。测试改为暂缓提醒，先断言没有关闭决定且任务仍运行，再放行并核对新等待和关闭。原有断言保留。Windows 本机定向复验通过。
- Windows 的 originating-client / verification-rejected 超过 5 秒，用时 5397 毫秒。前一轮相同业务源码 Windows 全套通过，本机单项 134 毫秒，未确认超时根因。未改超时和业务条件。

修订后的完整跨平台结果以 PR 对应提交的 CI 为准。
