# CC Bot 品牌素材

照常办公，多一位数字同事。

![CC Bot 设计预览](cc-bot-overview.png)

## 按使用场景选文件

| 场景 | 推荐文件 | 用法 |
| --- | --- | --- |
| 官网、控制台顶部 | [彩色横标](01-logo/cc-bot-horizontal-color.svg) | 浅色背景用蓝色图形与黑色字标。深色背景换用 [全白横标](01-logo/cc-bot-horizontal-white.svg) |
| 仓库、侧栏、小尺寸展示 | [独立图形](01-logo/cc-bot.svg) | 保留原稿方向。侧栏收起时隐藏字标 |
| 竖向排版 | [上下组合](01-logo/cc-bot-stacked-color.svg) | 用于封面、启动页、居中的介绍页 |
| 项目介绍、分享会 | [横版宣传图](02-campaign/cc-bot-launch.png) | 1920 × 1080 |
| GitHub 仓库分享 | [社交预览](02-campaign/github-social.png) | 1280 × 640，可上传至仓库的社交预览设置 |
| 网站链接卡片 | [分享卡片](02-campaign/social-card.png) | 1200 × 630，适合作为 og:image |
| 群聊或社交平台 | [竖版海报](02-campaign/group-poster.png) · [方形海报](02-campaign/social-square.png) | 1080 × 1440 或 1080 × 1080。周报对话是情景示例 |
| 品牌视觉 | [玻璃质感主图](03-brand/cc-bot-glass.png) · [文具应用示意](03-brand/cc-bot-stationery.png) | 主图左侧可放标题。立体效果和印刷品均为模拟图，制作物料以 01-logo 里的平面矢量稿为准 |
| 浏览器标签 | [自适应图标](04-web/favicon.svg) · [兼容图标](04-web/favicon.ico) | [接入说明](04-web/README.md) 含根域名和 /cc-bot/ 子路径两种示例 |
| 钉钉、飞书、GitHub 头像 | [蓝底头像](05-avatar/avatar-blue.png) | 1024 × 1024，已留圆形裁切空间。还可选墨黑或暖白底 |
| 应用图标 | [圆角版](05-avatar/app-icon.png) | 用于保留透明圆角的界面。系统自行裁切时选 04-web 内的满版图标 |

## 标志与配色

[查看不同尺寸和背景的效果](06-guide/logo-applications.png)

- 以 2 号稿的六端轮廓为准。项目名统一写作 **CC Bot**。横版、上下版和独立图形均提供了透明 PNG 与 SVG，字标已转为路径，无需安装字体。
- 主色蓝 `#2563EB`，墨黑 `#100F0E`，纸白 `#F8F7F2`，纯白 `#FFFFFF`。大面积蓝底用白标。浅色界面可用全黑标或蓝黑组合。
- 正文和图标的距离建议至少留出一个最大端点的直径。空间小于 96 像素时，优先只用独立图形。浏览器使用 04-web 提供的专用图标。
- 宣传标题沿用项目介绍的「照常办公，多一位数字同事。」。中文排版以微软雅黑粗体和常规体为主，网址使用 Cascadia Mono。竖版海报另附 [矢量版](02-campaign/group-poster.svg)。

## README 顶部

仓库 README 已使用本目录的深浅色横幅。横幅包含项目名和主标语，避免在页头重复展示。独立标志的官网版本位于 `website/public/cc-bot.svg`。

```html
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/02-campaign/readme-dark.svg">
    <img src="assets/brand/02-campaign/readme-light.svg" width="960" alt="CC Bot · 照常办公，多一位数字同事。">
  </picture>
</p>
```

[项目主页](https://zzusp.github.io/cc-bot/) · [项目仓库](https://github.com/zzusp/cc-bot)
