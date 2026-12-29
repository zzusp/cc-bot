<script setup>
import { computed } from 'vue'
import { useData, withBase } from 'vitepress'

const { page, theme } = useData()
const group = computed(() => {
  const path = `/${page.value.relativePath.replace(/\.md$/, '')}`
  return (Array.isArray(theme.value.sidebar) ? theme.value.sidebar : [])
    .find(section => section.items?.some(item => item.link.replace(/\/$/, '/index') === path))?.text || '参考资料'
})
</script>

<template>
  <nav class="nb-doc-context" aria-label="文档位置">
    <a :href="withBase('/guide/getting-started.html')">文档</a>
    <span class="nb-context-separator" aria-hidden="true"></span>
    <span>{{ group }}</span>
    <span class="nb-doc-emblem" aria-hidden="true">
      <img class="nb-theme-mark" :src="withBase('/cc-bot.svg')" alt="" width="54" height="54">
    </span>
  </nav>
</template>
