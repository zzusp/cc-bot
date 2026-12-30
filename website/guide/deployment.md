# 安装、部署与升级

## 选一种运行方式

- **源码运行：** 适合第一次尝试或开发。按[快速开始](/guide/getting-started)安装依赖、构建 Web 再启动。
- **Docker：** 从仓库根目录的 Dockerfile 构建镜像。镜像包含 Web 资源、无头 Chromium 和 Python 运行时（`python` / `python3`）。每个实例用自己的可写数据卷，按容器内运行用户设置访问权限。

```sh
docker build -t cc-bot:local .
docker volume create cc-bot-data
docker run --name cc-bot -p 127.0.0.1:8040:8040 \
  --env-file /path/to/private/cc-bot.env \
  -e CC_BOT_CONSOLE_HOST=0.0.0.0 \
  -v cc-bot-data:/opt/cc-bot/data cc-bot:local
```

环境文件是你自己保管的私有文件，含模型和控制台配置，不提交仓库。示例把端口只发布到宿主机回环。容器访问钉钉还需另行提供已配置的官方 DWS；不用钉钉则无需安装。通过网络访问控制台时，用私有、鉴权的 HTTPS 入口，不要直接公开端口。

## 升级和回退

1. 记下当前版本，确认近期执行与外发的状态；不要把结果未知当成发送失败。
2. 按一致性要求备份实例数据；不要直接复制正在写入的 SQLite 主文件而忽略伴随文件。
3. 先在独立数据目录验证目标版本。更新运行版本后，分别验证登录、模型、选定渠道和已有任务的续办。
4. 回退前确认旧版本能读取现有数据；不要让两个进程同时写同一实例数据，也不要靠重放原消息做回退。

数据目录与注意事项见[数据和权限](/guide/security)。独立测试细节见[验收手册](https://github.com/zzusp/cc-bot/blob/main/docs/independent-uat.md)。
