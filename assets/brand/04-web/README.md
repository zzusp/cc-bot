# CC Bot 网页图标

将本目录里的图标和 `site.webmanifest` 一起复制到站点入口所在目录，保留文件名。根据实际部署路径，选择下方一组标签放进 HTML 的 `<head>`。替换旧的图标和清单标签，避免浏览器同时读到两套配置。

## 部署在域名根路径 `/`

```html
<link rel="icon" href="/favicon.ico" sizes="16x16 20x20 24x24 32x32 48x48 64x64">
<link rel="icon" href="/favicon.svg" type="image/svg+xml" sizes="any">
<link rel="apple-touch-icon" href="/apple-touch-icon.png" sizes="180x180">
<link rel="manifest" href="/site.webmanifest">
<meta name="theme-color" content="#2563EB">
```

## 部署在子路径 `/cc-bot/`

```html
<link rel="icon" href="/cc-bot/favicon.ico" sizes="16x16 20x20 24x24 32x32 48x48 64x64">
<link rel="icon" href="/cc-bot/favicon.svg" type="image/svg+xml" sizes="any">
<link rel="apple-touch-icon" href="/cc-bot/apple-touch-icon.png" sizes="180x180">
<link rel="manifest" href="/cc-bot/site.webmanifest">
<meta name="theme-color" content="#2563EB">
```

清单里的应用入口、作用域和图标地址均相对于清单文件解析。按上面任一方式部署，无需修改清单。若站点已有应用清单，可只合并 `icons` 数组，保留原有应用 ID、启动地址和显示设置。建议服务器将 SVG 作为 `image/svg+xml`、清单作为 `application/manifest+json` 返回。

## 选择文件

| 文件 | 用途 |
| --- | --- |
| `favicon.svg` | 透明背景。浅色模式用墨黑图形，深色模式用白色图形。支持的浏览器按配色偏好自动切换。 |
| `favicon.ico` | 透明背景上的钴蓝图形，内含 16、20、24、32、48、64 像素六种尺寸，配色固定。 |
| `favicon-light-16.png`、`favicon-light-32.png` | 供浅色背景使用的墨黑图形。 |
| `favicon-dark-16.png`、`favicon-dark-32.png` | 供深色背景使用的白色图形。 |
| `apple-touch-icon.png` | 180 × 180 像素，供 Apple 设备添加到主屏幕。 |
| `web-app-192.png`、`web-app-512.png` | 应用清单常规图标，钴蓝铺底，白色标志。 |
| `maskable-512.png` | 供系统裁切图标形状。白色标志完整落在直径为画布宽度 80% 的中心安全圆内。 |

手机图标已铺满底色，保留直角供系统裁切。只需要浏览器标签页图标时，复制 SVG 与 ICO 并保留前两行 `link` 即可。
