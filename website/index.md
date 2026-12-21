---
layout: home
title: CC Bot | 自己部署的任务助手
hero:
  name: CC Bot
  text: 把任务交出去，也能接着跟进。
  tagline: 基于 Claude Agent SDK。在 Web 或已接入的聊天渠道交代工作，进度、检查时间和交付结果留在原任务。
  actions:
    - theme: brand
      text: 快速开始
      link: /guide/getting-started
    - theme: alt
      text: 查看使用文档
      link: /guide/usage
    - theme: alt
      text: GitHub
      link: https://github.com/zzusp/cc-bot
features:
  - title: 找回原任务
    details: 补材料或改要求时沿用原任务。任务详情可回看会话、工具执行与 TASK.md。
    link: /guide/usage
    linkText: 任务与会话
  - title: 在常用渠道交代工作
    details: 先用 Web 试一件事，再按需接入钉钉或飞书。收到了消息和确认发出回复是两回事。
    link: /guide/channels
    linkText: 渠道接入
  - title: 让重复的工作有安排
    details: 用定时任务做重复检查，把下次仍适用的约定和做法留给记忆与 Skills。
    link: /guide/automation
    linkText: 定时、记忆与 Skills
---

<div class="flow-wrap">
  <div class="flow-kicker">一个任务，从接手到回报</div>
  <h2>不必每次解释到哪一步了</h2>
  <ol class="flow-list">
    <li><strong>01 · 交代</strong><span>Router 接收消息，能直接答就答，需要执行则交给 Lead。</span></li>
    <li><strong>02 · 推进</strong><span>Lead 在原任务里工作。需要等材料时，留下检查时间；材料到了，沿原任务继续。</span></li>
    <li><strong>03 · 回报</strong><span>需要对外回复时由 Router 投递。看渠道回执，区分已确认发送和结果未知。</span></li>
  </ol>
</div>

## 从哪里开始？

- **第一次安装：** 按[快速开始](/guide/getting-started)验证模型、控制台和一条小任务。
- **准备给团队用：** 先读[数据和权限](/guide/security)，再按需配[渠道](/guide/channels)。
- **已有安装：** 查看[部署与升级](/guide/deployment)和[维护参考](/reference/)。

本站只提供产品介绍和手册。要发送消息、查看任务或修改配置，请打开你自己的 CC Bot 实例。
