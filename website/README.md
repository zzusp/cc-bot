# CC Bot 官网和使用手册

本站使用 VitePress，与运行中的 CC Bot 控制台分开。只发布本目录中经维护者审阅的静态页面，不发布仓库的其他文档目录、实例数据或凭据。

```sh
cd website
npx --yes pnpm@11.25.0 install --frozen-lockfile
npx --yes pnpm@11.25.0 build
npx --yes pnpm@11.25.0 preview --port 19100
```

打开 `http://127.0.0.1:19100/cc-bot/`。GitHub Pages 的发布源设为 GitHub Actions。构建目标只有 `.vitepress/dist`，项目路径是 `/cc-bot/`。网站发布与 CC Bot 实例的 UAT 或生产部署无关。
