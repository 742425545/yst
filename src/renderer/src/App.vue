<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watchEffect } from 'vue'
import { NConfigProvider, darkTheme, zhCN, dateZhCN, type GlobalThemeOverrides } from 'naive-ui'
import { useAppStore } from './stores/app'
import MainLayout from './layouts/MainLayout.vue'

const appStore = useAppStore()

/**
 * 系统配色偏好（auto 模式监听）。
 * 必须监听 matchMedia 的 change 事件：computed 里只读 matches 不会随系统切换重算，
 * 否则"跟随系统"只在启动那一刻生效。
 */
const prefersDark = ref(false)
const mq = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null
if (mq) {
  prefersDark.value = mq.matches
  const onChange = (e: MediaQueryListEvent): void => {
    prefersDark.value = e.matches
  }
  mq.addEventListener('change', onChange)
  onBeforeUnmount(() => mq.removeEventListener('change', onChange))
} else {
  prefersDark.value = true
}
const systemPrefersDark = computed(() => prefersDark.value)

/** 是否浅色主题（body class、naive 主题、标题栏配色三处共用） */
const isLightTheme = computed(() => {
  const t = appStore.settings.uiTheme
  return t === 'light' || (t === 'auto' && !systemPrefersDark.value)
})

/** naive 主题：浅色返回 null */
const naiveTheme = computed(() => (isLightTheme.value ? null : darkTheme))

// 主题微调：主色偏绿（运维工具风格），圆角收敛。
// Radio 的聚焦描边去除是全主题的；radio 选中字色与弹窗背景的覆盖仅深色主题需要——
// Naive 深色默认 radio 选中是"绿底黑字"（baseColor=#000）、弹窗背景偏亮（#2c2c32）
const themeOverrides = computed<GlobalThemeOverrides>(() => {
  const common = {
    primaryColor: '#18a058',
    primaryColorHover: '#36ad6a',
    primaryColorPressed: '#0c7a43',
    borderRadius: '4px'
  }
  // 所有主题都去掉 radio-button 聚焦时的绿色描边扩散（默认选中无 focus 态是干净的，
  // 鼠标点击选中后带一圈 box-shadow 描边，两者观感不一致）
  const Radio = { buttonBoxShadowFocus: 'none' }
  if (isLightTheme.value) return { common, Radio }
  return {
    common: { ...common, modalColor: '#1b1e24' }, // 弹窗背景与面板统一，深色里不再是块"亮板子"
    // Naive 深色默认 radio 选中是"绿底黑字"（baseColor=#000），改为白字
    Radio: { ...Radio, buttonTextColorActive: '#ffffff' }
  }
})

/** 标题栏配色表：常态 / 弹层压暗（压暗色为遮罩 rgba(0,0,0,.45) 叠加主题背景的近似色） */
const TITLEBAR_COLORS = {
  light: { normal: ['#ffffff', '#57606a'], dimmed: ['#898b8f', '#eceef0'] },
  dark: { normal: ['#1b1e24', '#c9cdd4'], dimmed: ['#0c0d10', '#6b7280'] }
} as const

/** 是否有弹层（modal/dialog/drawer）打开——用于联动压暗系统标题栏 */
let modalOpen = false

/**
 * 应用标题栏颜色：无边框窗口的系统按钮（titleBarOverlay）不受网页遮罩影响，
 * 弹层打开时把标题栏也调成遮罩色调，视觉上整个窗口一起"变灰"。
 */
function applyTitleBarColors(): void {
  const palette = TITLEBAR_COLORS[isLightTheme.value ? 'light' : 'dark'][modalOpen ? 'dimmed' : 'normal']
  void window.api.setTitleBarColors({ color: palette[0], symbolColor: palette[1] })
}

// body 主题类（CSS 变量切换）+ 自定义标题栏颜色联动
watchEffect(() => {
  document.body.classList.toggle('theme-light', isLightTheme.value)
  document.body.classList.toggle('theme-dark', !isLightTheme.value)
  applyTitleBarColors()
})

// 监听 DOM 变化联动标题栏明暗：弹层遮罩的显示/隐藏（插入移除或 display 切换）都会触发；
// subtree+attributes 会覆盖终端输出等高频变化，用 rAF 合并到每帧最多检查一次
onMounted(() => {
  let pending = false
  let rafId = 0
  const check = (): void => {
    pending = false
    const open = Array.from(
      document.querySelectorAll('.n-modal-mask, .n-dialog-mask, .n-drawer-mask')
    ).some((el) => el.getClientRects().length > 0)
    if (open !== modalOpen) {
      modalOpen = open
      applyTitleBarColors()
    }
  }
  const observer = new MutationObserver(() => {
    if (pending) return
    pending = true
    rafId = requestAnimationFrame(check)
  })
  observer.observe(document.body, { childList: true, subtree: true, attributes: true })
  onBeforeUnmount(() => {
    observer.disconnect()
    if (rafId) cancelAnimationFrame(rafId)
  })
})
</script>

<template>
  <n-config-provider
    :theme="naiveTheme"
    :locale="zhCN"
    :date-locale="dateZhCN"
    :theme-overrides="themeOverrides"
    style="height: 100%"
  >
    <n-message-provider>
      <n-dialog-provider>
        <MainLayout />
      </n-dialog-provider>
    </n-message-provider>
  </n-config-provider>
</template>

<style>
/* ===== 主题变量（深色为默认，body.theme-light 覆盖为浅色） ===== */
body.theme-dark {
  --bg: #16181d;
  --bg-panel: #1b1e24;
  --bg-hover: #23262e;
  --bg-active: #2a2e36;
  --border: #2a2e36;
  --text: #e2e4e9;
  --text-dim: #9aa0ab;
  --text-faint: #6b7280;
  --primary: #18a058;
  --primary-bright: #36ad6a;
  --warn: #f0a020;
  --danger: #d03050;
}
body.theme-light {
  --bg: #f7f8fa;
  --bg-panel: #ffffff;
  --bg-hover: #f0f1f4;
  --bg-active: #e6e8ec;
  --border: #e0e3e8;
  --text: #24292f;
  --text-dim: #57606a;
  --text-faint: #8b949e;
  --primary: #18a058;
  --primary-bright: #0c7a43;
  --warn: #d97706;
  --danger: #cf222e;
}

* {
  box-sizing: border-box;
}
/* 鼠标点击产生的系统 focus 描边（颜色跟随 Windows 强调色，常为黄色）全局去掉；
   按钮连 focus-visible 描边也去掉（Chromium 对点击后的按钮仍标记 focus-visible，
   Esc 关弹窗后会残留描边）；文本输入类的焦点提示保留并统一为主题色 */
:focus:not(:focus-visible) {
  outline: none;
}
button:focus-visible {
  outline: none;
}
:focus-visible {
  outline: 2px solid var(--primary);
  outline-offset: 1px;
}
/* 深色主题弹窗：背景已随主题统一（themeOverrides.modalColor），这里补细边框表达层级、
   并把默认的三层黑色扩散阴影换成一层轻投影（深色背景上重阴影会显得边缘发脏） */
body.theme-dark .n-card.n-modal {
  border: 1px solid rgba(255, 255, 255, 0.08);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.4) !important;
}
body {
  font-family: 'Segoe UI', 'Microsoft YaHei', sans-serif;
  font-size: 13px;
  color: var(--text);
  background: var(--bg);
}
</style>
