<script setup>
import { withBase } from 'vitepress'
import HomeIcon from './HomeIcon.vue'

const guide = path => withBase('/guide/' + path + '.html')
const github = 'https://github.com/zzusp/cc-bot'
const workGuide = guide('automation')
const capabilities = [
  { icon:'task', label:'任务', title:'任务', text:'同一件事由原 Lead 负责到底。补充要求、会话、工具调用和结果都可以沿原任务查看。', link:guide('usage'), action:'怎么跟进任务' },
  { icon:'channel', label:'渠道', title:'多渠道协作', text:'钉钉、飞书、Web 可以组合用。群里交代，私聊协作，同事不必换地方办公。', link:guide('channels') + '#multi-channel', action:'渠道怎么配合' },
  { icon:'time', label:'定时', title:'定时任务', text:'单次、固定间隔、指定时区的 Cron 都能安排；到点按计划推进，不必手动提醒。', link:workGuide, action:'怎么设定时任务' },
  { icon:'memory', label:'记忆', title:'记忆', text:'结合记忆与原始证据独立判断。记录已核实、以后还能用的事实与约定。', link:workGuide, action:'记忆怎么用' },
  { icon:'skill', label:'Skills', title:'Skills', text:'按任务需要使用实例中已安装的 Skills，在「自进化」可以查看。', link:workGuide, action:'技能怎么用' },
  { icon:'evolution', label:'自进化', title:'复盘', text:'复盘有证据、下次还能用的经验。不是每个任务都硬凑一条记忆。', link:workGuide, action:'了解复盘' }
]
const onboarding = [
  { name:'Bot 设定', href:guide('usage') + '#bot-settings', use:'写长期适用的规则', notes:'临时要求还是放在当下的任务里。' },
  { name:'先认识联系人', href:guide('usage') + '#contacts', use:'搞清楚该找谁', notes:'告诉 Bot 谁负责什么，以及用哪个已接入的会话联系。' },
  { name:'渠道配置', href:guide('channels') + '#channel-setup', use:'接入工作群与私聊', notes:'验证接收和外发，按实际需要授权。' },
  { name:'兜底渠道', href:guide('channels') + '#assistance-fallback', use:'找不到负责人时去哪里求助', notes:'按配置使用合适的会话；不把只限私聊的信息发到群里。' }
]
const faq = [
  { title:'同事需要安装另一个软件吗？', text:'不需要。管理员接入并授权后，同事照常在钉钉、飞书的群聊或私聊里沟通。', link:guide('channels') + '#multi-channel', action:'查看渠道用法' },
  { title:'能用自己的模型吗？', text:'可以。按角色选择 Claude 或兼容模型，也支持 Codex OAuth 和官方 ChatGPT 订阅授权。', link:guide('models'), action:'怎么配置模型' },
  { title:'卡住的时候，会等我想起来再问吗？', text:'需要外部协助时，会主动通过已授权会话询问实际负责人；收到回复或到检查时间后，继续原任务。', link:guide('usage') + '#proactive', action:'看主动跟进怎么用' },
  { title:'聊天记录和文件存在哪？', text:'任务、文件和配置由自己部署的实例管理。模型请求发给你配置的服务，官网不接收消息。', link:guide('security'), action:'数据和权限说明' }
]
</script>

<template>
  <div class="nb-home">
    <section class="nb-hero" aria-labelledby="home-title">
      <div class="nb-orbit" aria-hidden="true">
        <svg class="nb-orbit-paths" viewBox="0 0 560 240" fill="none" focusable="false">
          <ellipse cx="280" cy="120" rx="237" ry="80" transform="rotate(-11 280 120)" />
          <ellipse cx="280" cy="120" rx="171" ry="57" transform="rotate(17 280 120)" />
          <circle class="nb-orbit-spark" cx="447" cy="73" r="4" />
          <circle class="nb-orbit-spark" cx="127" cy="153" r="3" />
          <circle class="nb-orbit-spark" cx="347" cy="193" r="3" />
        </svg>
        <div class="nb-moon">
          <svg viewBox="0 0 48 48" fill="currentColor" focusable="false">
            <path d="M34 29A15 15 0 0 1 19 10a15 15 0 1 0 15 19Z" />
            <path d="m33 10 1.3 3.7L38 15l-3.7 1.3L33 20l-1.3-3.7L28 15l3.7-1.3Z" />
          </svg>
        </div>
        <span v-for="item in capabilities" :key="item.icon" :class="['nb-orbit-node', `nb-orbit-${item.icon}`]">
          <HomeIcon :name="item.icon" />
          {{ item.label }}
        </span>
      </div>
      <p class="nb-eyebrow">开源，支持本地、云端安装</p>
      <h1 id="home-title">CC Bot</h1>
      <p class="nb-tagline">照常办公，多一位数字同事。</p>
      <p class="nb-lead">照常用钉钉或飞书等已有软件，不用换软件，也不用学新流程。群里交代、私聊协作；遇到问题，CC Bot 主动找负责人。</p>
      <div class="nb-actions">
        <a class="nb-button nb-button-primary" :href="guide('getting-started')">安装指南 <HomeIcon name="arrow" /></a>
        <a class="nb-button nb-button-secondary" :href="github">看源码 <HomeIcon name="external" /></a>
      </div>
    </section>

    <section class="nb-story" aria-labelledby="story-title">
      <div class="nb-story-copy">
        <h2 id="story-title">你照常沟通，<br>它接着推进。</h2>
        <p>同一件事可以从群里开始，到私聊补齐材料，再回原会话交付。它会理解目标、主动查证，有需要就组织协作，遇到阻塞主动找负责人。</p>
        <a class="nb-text-link" :href="guide('usage') + '#proactive'">看任务怎么继续 <HomeIcon name="external" /></a>
      </div>
      <figure class="nb-demo">
        <div class="nb-demo-top">
          <img :src="withBase('/cc-bot.svg')" alt="" width="26" height="26">
          <strong>核对新版验收条件</strong>
          <span>示例</span>
        </div>
        <ol class="nb-review">
          <li><HomeIcon name="check" /><div><strong>在项目群接手</strong><p>钉钉项目群：“请核对新版能不能验收。”</p></div></li>
          <li><HomeIcon name="memory" /><div><strong>主动私聊负责人</strong><p>缺验收记录，主动向负责人询问并留下检查时间。</p></div></li>
          <li><HomeIcon name="skill" /><div><strong>继续原任务，回原群</strong><p>收到材料后完成核对，按授权回报结果。</p></div></li>
        </ol>
      </figure>
    </section>

    <section class="nb-section" aria-labelledby="capabilities-title">
      <h2 id="capabilities-title">CC Bot 能做什么？</h2>
      <div class="nb-capabilities">
        <article v-for="item in capabilities" :key="item.title">
          <HomeIcon class="nb-feature-mark" :name="item.icon" />
          <h3>{{ item.title }}</h3><p>{{ item.text }}</p>
          <a class="nb-text-link" :href="item.link">{{ item.action }} <HomeIcon :name="item.external ? 'external' : 'arrow'" /></a>
        </article>
      </div>
    </section>

    <section class="nb-section nb-advantages" aria-labelledby="advantages-title">
      <h2 id="advantages-title">为什么用 CC Bot？</h2>
      <dl>
        <div><dt>日常办公不用换地方</dt><dd>接入公司现有的沟通工具后，同事照常在群里或私聊里交代工作，不需要再打开一个工作台。</dd></div>
        <div><dt>遇到问题会主动找人</dt><dd>缺资料、反馈或授权时，先找实际负责人；长期适用的业务要求写进<a class="nb-text-link" :href="guide('usage') + '#bot-settings'">工作原则</a>，让 Bot 更贴合你的业务做法。</dd></div>
        <div><dt>不只照做，也会思考</dt><dd>理解要求背后的目的，查证已有事实，分析关联影响和可选方案，再由任务负责人决定怎么做。<a class="nb-text-link" :href="guide('usage') + '#team-collaboration'">了解 Think 与 Lead</a>。</dd></div>
        <div><dt>像团队一样一起工作</dt><dd>复杂任务由 Lead 按需组织独立团队成员、子 Agent 或 Workflow；Think 负责思考，Review 独立复核对外内容。<a class="nb-text-link" :href="guide('usage') + '#team-collaboration'">了解多 Agent 协作</a>。</dd></div>
        <div><dt>任务进展有据可查</dt><dd>同一个任务保留对话、工作记录与实际回执，区分预计完成、下次汇报和内部检查时间。<a class="nb-text-link" :href="guide('usage') + '#task-times'">任务如何跟进</a>。</dd></div>
        <div><dt>做完有结果，下次还能用</dt><dd>材料、过程和产物都留在原任务。从有依据的工作经验中学习，持续更新<a class="nb-text-link" :href="workGuide">共享记忆</a>。</dd></div>
      </dl>
    </section>

    <section class="nb-section nb-compare" aria-labelledby="compare-title">
      <h2 id="compare-title">像带新同事一样，给 Bot 做个入职培训</h2>
      <p>装好后，先花几分钟介绍公司做什么、团队在忙哪些项目、平时怎么协作、遇到问题找谁。它就不用每接一件事，都从头问一遍。</p>
      <p><a class="nb-text-link" :href="guide('usage') + '#bot-onboarding'">看入职培训示例 <HomeIcon name="arrow" /></a></p>
      <p>再按需要配好规则、联系人和渠道，同事照常沟通。</p>
      <table aria-labelledby="compare-title">
        <thead><tr><th scope="col">配置</th><th scope="col">适合做什么</th><th scope="col">怎么用</th></tr></thead>
        <tbody>
          <tr v-for="item in onboarding" :key="item.name">
            <th scope="row"><a class="nb-text-link" :href="item.href">{{ item.name }}</a></th>
            <td>{{ item.use }}</td><td>{{ item.notes }}</td>
          </tr>
        </tbody>
      </table>
    </section>

    <section class="nb-section nb-faq" aria-labelledby="faq-title">
      <div><h2 id="faq-title">常见问题</h2></div>
      <div class="nb-answers">
        <details v-for="item in faq" :key="item.title">
          <summary>{{ item.title }} <span aria-hidden="true"></span></summary>
          <p>{{ item.text }}</p>
          <a class="nb-text-link" :href="item.link">{{ item.action }} <HomeIcon name="arrow" /></a>
        </details>
      </div>
    </section>

    <section class="nb-closing" aria-labelledby="start-title">
      <h2 id="start-title">搭建自己的 CC Bot</h2>
      <p>按文档安装，连上自己的模型，再试一个小任务。</p>
      <a class="nb-button nb-button-primary" :href="guide('getting-started')">打开快速开始 <HomeIcon name="arrow" /></a>
      <p class="nb-safety">默认情况下，启动 CC Bot 的账号及其运行环境决定 Bot 能访问什么。建议用权限较少的账号运行，不要把控制台直接开放到公网。<a class="nb-text-link" :href="guide('security')">先看权限说明</a></p>
    </section>
  </div>
</template>
