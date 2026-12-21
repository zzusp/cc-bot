---
layout: home
title: CC Bot | 开源、自托管的任务助手
description: 用自己的模型部署 CC Bot，在 Web、钉钉或飞书交代工作，让任务有记录、有检查时间，也能沿原会话继续。
hero:
  name: CC Bot
  text: 交代一次，接着把事情做完。
  tagline: 开源、自托管的任务助手。在 Web 或已接入的钉钉、飞书交代工作。后续补材料、查进度、看结果，都回到同一个任务。
  image:
    src: /cc-bot-orbit.svg
    alt: CC Bot 月亮图标，沿轨道串起消息、任务、定时检查和结果
  actions:
    - theme: brand
      text: 搭建自己的 CC Bot
      link: /guide/getting-started
    - theme: alt
      text: 查看使用文档
      link: /guide/usage
features:
  - title: 任务不会散在聊天里
    details: 同一件事留在同一个任务。补充要求不用重讲背景，任务详情能回看消息、工具调用和 TASK.md。
    link: /guide/usage
    linkText: 查看任务与会话
  - title: 等材料时也有下次检查
    details: 需要等人、等结果时，任务可以留下检查时间。到点后继续原任务，不必让模型一直运行。
    link: /guide/automation
    linkText: 了解定时检查
  - title: 从 Web 开始，按需接渠道
    details: 先用 Web 跑通一件事，再接入钉钉或飞书。接到消息和确认发出回复分开记录。
    link: /guide/channels
    linkText: 查看渠道配置
---

<div class="flow-wrap">
  <div class="flow-kicker">从第一句话到交付</div>
  <h2>一件事，始终在同一个任务里</h2>
  <ol class="flow-list">
    <li><strong>01 · 交代</strong><span>比如「检查新版本是否可验收，缺材料就留个检查时间」。Router 接到消息，能直接答就答，需要执行就交给 Lead。</span></li>
    <li><strong>02 · 推进</strong><span>Lead 核对已有材料。后来补一条验收记录，继续原任务；还得等时，留下下一次检查时间。</span></li>
    <li><strong>03 · 回报</strong><span>回任务详情看过程和结果。需要对外发消息时由 Router 投递，以渠道回执确认是否发出。</span></li>
  </ol>
</div>

## 按自己的方式运行

<div class="home-guide-grid">

### 用自己的模型和配置

CC Bot 基于 Claude Agent SDK。先配置可用的模型服务，再按需为 Router、Lead 和 Reviewer 选择模型。[查看模型配置](/guide/models)

### 把常做的事留下来

用定时任务做重复检查；把长期适用的约定放进记忆，把经常用到的做法写成 Skills。[查看定时、记忆与 Skills](/guide/automation)

</div>

第一次给团队用？[写好 Bot 设定](/guide/usage#bot-settings)、[先认识联系人](/guide/usage#contacts)，再[配渠道](/guide/channels#channel-setup)和[设兜底](/guide/channels#assistance-fallback)。

## 开始前，你可能想知道

<div class="home-faq">

<details>
<summary>要先配置钉钉或飞书吗？</summary>

不用。启动自己的实例即可用 Web 试一件小任务。只有配置并授权了相应渠道，CC Bot 才会通过它收发消息。

</details>
<details>
<summary>数据会放在官网上吗？</summary>

不会。官网只提供介绍和文档；任务、文件与实例配置由你部署的服务管理。模型请求会发往你配置的服务，请先读[数据和权限](/guide/security)。

</details>
<details>
<summary>已有实例，去哪里看升级和排障？</summary>

先看[部署与升级](/guide/deployment)，常用参数、文档与排障入口见[参考资料](/reference/)。

</details>

</div>

<div class="home-start">

## 先用 Web 跑通一件小事

准备模型凭据，启动自己的实例，在网页交代一个小任务，再回任务详情看它是怎么做的。

[按快速开始上手 →](/guide/getting-started)

</div>
