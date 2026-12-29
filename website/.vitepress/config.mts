import {defineConfig} from 'vitepress';

const repository = 'https://github.com/zzusp/cc-bot';
/** MiniSearch's normal query tokenizer treats a Chinese phrase as one term.
 * Index short Han phrases alongside the normal words so queries like “检查时间” match. */
function tokenize(text: string): string[] {
  const words = text.split(/[\p{Z}\p{P}\s]+/u).filter(Boolean);
  for (const match of text.matchAll(/\p{Script=Han}+/gu)) {
    const chars = [...match[0]];
    for (let start = 0; start < chars.length; start++) {
      for (let length = 2; length <= 6 && start + length <= chars.length; length++) {
        words.push(chars.slice(start, start + length).join(''));
      }
    }
  }
  return words;
}

export default defineConfig({
  lang: 'zh-CN',
  title: 'CC Bot',
  description: '基于 Claude Agent SDK 的开源数字同事。自主思考、团队协作、主动推进，支持本地和云端部署。',
  base: '/cc-bot/',
  head: [
    ['link', {rel: 'icon', href: '/cc-bot/favicon.ico', sizes: '16x16 20x20 24x24 32x32 48x48 64x64'}],
    ['link', {rel: 'icon', href: '/cc-bot/favicon.svg', type: 'image/svg+xml', sizes: 'any'}],
    ['link', {rel: 'apple-touch-icon', href: '/cc-bot/apple-touch-icon.png', sizes: '180x180'}],
    ['meta', {property: 'og:image', content: 'https://zzusp.github.io/cc-bot/cc-bot-social.jpg'}],
    ['meta', {property: 'og:image:width', content: '1200'}],
    ['meta', {property: 'og:image:height', content: '630'}],
    ['meta', {property: 'og:image:alt', content: 'CC Bot 品牌宣传图'}],
    ['meta', {name: 'twitter:card', content: 'summary_large_image'}],
  ],
  lastUpdated: true,
  themeConfig: {
    logo: {light: '/cc-bot-horizontal-color.svg', dark: '/cc-bot-horizontal-white.svg', alt: 'CC Bot'},
    siteTitle: false,
    nav: [{text: '快速开始', link: '/guide/getting-started'}, {text: '使用文档', link: '/guide/usage'}, {text: '参考资料', link: '/reference/'}],
    sidebar: [
      {text: '开始使用', items: [{text: '快速开始', link: '/guide/getting-started'}, {text: '安装与部署', link: '/guide/deployment'}, {text: '模型与配置', link: '/guide/models'}]},
      {text: '日常使用', items: [{text: '任务与会话', link: '/guide/usage'}, {text: '渠道接入', link: '/guide/channels'}, {text: '定时、记忆与 Skills', link: '/guide/automation'}]},
      {text: '管理与排障', items: [{text: '数据和权限', link: '/guide/security'}, {text: '参考资料', link: '/reference/'}]},
    ],
    search: {provider: 'local', options: {miniSearch: {options: {tokenize}}, translations: {
      button: {buttonText: '搜索文档', buttonAriaLabel: '搜索文档'},
      modal: {noResultsText: '没有匹配的文档', resetButtonTitle: '清除搜索', footer: {selectText: '打开', navigateText: '切换', closeText: '关闭'}}
    }}},
    outline: {level: [2, 3], label: '本页内容'},
    docFooter: {prev: '上一篇', next: '下一篇'},
    sidebarMenuLabel: '文档目录',
    returnToTopLabel: '返回顶部',
    darkModeSwitchLabel: '深浅外观',
    lastUpdated: {text: '最后更新'},
    socialLinks: [{icon: 'github', link: repository}],
    editLink: {pattern: repository + '/edit/main/website/:path', text: '在 GitHub 上编辑此页'},
    footer: {message: '这是公开介绍和使用手册。任务和凭据只在你部署的控制台中操作。', copyright: 'CC Bot · MIT License'},
  },
});
