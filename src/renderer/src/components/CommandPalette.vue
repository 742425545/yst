<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { NIcon, NInput } from 'naive-ui'
import { BuildOutline, FolderOpenOutline, TerminalOutline } from '@vicons/ionicons5'
import { useAppStore } from '../stores/app'
import { useDeployStore } from '../stores/deploy'
import { useNavStore } from '../stores/nav'
import { tabTitleOf, useTabsStore } from '../stores/tabs'
import { useTerminalCwdStore } from '../stores/terminal-cwd'

const props = defineProps<{ show: boolean }>()
const emit = defineEmits<{
  (e: 'update:show', v: boolean): void
  /** 面板无法直接执行的全局动作 */
  (e: 'action', key: 'new-server' | 'settings' | 'transfers' | 'toggle-theme' | 'toolbox' | 'ai'): void
}>()

const appStore = useAppStore()
const tabsStore = useTabsStore()
const deployStore = useDeployStore()
const cwdStore = useTerminalCwdStore()
const navStore = useNavStore()

const keyword = ref('')
const selectedIndex = ref(0)

/** 可执行命令项 */
interface CommandItem {
  key: string
  /** 显示名 */
  label: string
  /** 补充说明（主机 / 步数 / 当前目录等） */
  sub?: string
  /** 分组标签 */
  group: string
  /** 执行 */
  run: () => void
}

/** 目录项（当前终端的目录）——异步查一次，打开面板时刷新 */
const dirItems = ref<CommandItem[]>([])
/** 目录查询请求序号（面板快速开关/切服务器时丢弃旧结果） */
let dirSeq = 0

async function loadDirs(): Promise<void> {
  const seq = ++dirSeq
  dirItems.value = []
  const tab = tabsStore.activeTab
  if (!tab?.serverId) return
  const serverId = tab.serverId
  const cwd = await cwdStore.cwdOf(serverId).catch(() => undefined)
  if (!cwd || seq !== dirSeq || tabsStore.activeTab?.serverId !== serverId) return
  dirItems.value = [
    {
      key: 'dir-cwd',
      label: `在文件面板打开：${cwd}`,
      sub: '当前终端目录',
      group: '目录',
      run: () => {
        navStore.requestSftp(serverId, cwd)
        void tabsStore.open(serverId, 'sftp')
      }
    }
  ]
}

const commands = computed<CommandItem[]>(() => {
  const items: CommandItem[] = [
    { key: 'new-server', label: '新建服务器', group: '全局', run: () => emit('action', 'new-server') },
    { key: 'settings', label: '打开设置', group: '全局', run: () => emit('action', 'settings') },
    { key: 'transfers', label: '打开传输面板', group: '全局', run: () => emit('action', 'transfers') },
    { key: 'toolbox', label: '打开运维工具箱', group: '全局', run: () => emit('action', 'toolbox') },
    { key: 'ai', label: '打开 AI 运维助手', group: '全局', run: () => emit('action', 'ai') },
    { key: 'toggle-theme', label: '切换深色/浅色主题', group: '全局', run: () => emit('action', 'toggle-theme') },
    { key: 'forward', label: '端口转发 / 隧道', group: '全局', run: () => void tabsStore.open('', 'forward') },
    { key: 'batch', label: '批量执行命令', group: '全局', run: () => void tabsStore.open('', 'batch') }
  ]
  // 服务器：连接终端 / 打开文件（按名称、主机、备注可搜）
  for (const s of appStore.servers) {
    items.push({
      key: `term-${s.id}`,
      label: `连接终端：${s.name}`,
      sub: `${s.host} · ${s.username}`,
      group: '服务器',
      run: () => void tabsStore.open(s.id, 'terminal')
    })
    items.push({
      key: `sftp-${s.id}`,
      label: `打开文件：${s.name}`,
      sub: s.host,
      group: '服务器',
      run: () => void tabsStore.open(s.id, 'sftp')
    })
  }
  // 已打开的标签：切换
  for (const t of tabsStore.tabs) {
    items.push({
      key: `tab-${t.id}`,
      label: `切换标签：${tabTitleOf(t)}`,
      sub: t.id === tabsStore.activeId ? '当前' : undefined,
      group: '标签',
      run: () => (tabsStore.activeId = t.id)
    })
  }
  // 部署方案：打开并选中
  for (const p of appStore.data?.deployProfiles ?? []) {
    items.push({
      key: `deploy-${p.id}`,
      label: `部署方案：${p.name}`,
      sub: `${appStore.serverName(p.serverId)} · ${p.steps.filter((s) => s.enabled).length} 步`,
      group: '部署方案',
      run: () => {
        void tabsStore.open('', 'deploy')
        // 打开部署中心后选中该方案（下一帧生效，避免视图还没挂载）
        setTimeout(() => deployStore.setEditing(p.id, p), 60)
      }
    })
  }
  return items
})

/** 过滤后的命令（标签/方案/目录的补充说明也参与匹配） */
const filtered = computed(() => {
  const k = keyword.value.trim().toLowerCase()
  const all = [...commands.value, ...dirItems.value]
  if (!k) return all
  return all.filter(
    (c) =>
      c.label.toLowerCase().includes(k) ||
      (c.sub ?? '').toLowerCase().includes(k) ||
      c.group.toLowerCase().includes(k)
  )
})

watch(filtered, () => (selectedIndex.value = 0))

/** 输入框引用（动态挂载时 autofocus 不可靠，需要手动聚焦） */
const inputRef = ref<{ focus: () => void } | null>(null)

/** 全局 Esc 关闭（捕获阶段，避免焦点不在输入框时按键漏进终端） */
function globalEsc(e: KeyboardEvent): void {
  if (props.show && e.key === 'Escape') {
    e.preventDefault()
    e.stopImmediatePropagation()
    emit('update:show', false)
  }
}

watch(
  () => props.show,
  (v) => {
    if (v) {
      keyword.value = ''
      selectedIndex.value = 0
      void nextTick(() => inputRef.value?.focus())
      void loadDirs()
      window.addEventListener('keydown', globalEsc, true)
    } else {
      dirSeq++
      window.removeEventListener('keydown', globalEsc, true)
    }
  }
)
onBeforeUnmount(() => window.removeEventListener('keydown', globalEsc, true))

/** 执行选中项并关闭 */
function run(item: CommandItem): void {
  emit('update:show', false)
  item.run()
}

/** 键盘导航 */
function onKeydown(e: KeyboardEvent): void {
  if (e.key === 'ArrowDown') {
    e.preventDefault()
    selectedIndex.value = Math.min(selectedIndex.value + 1, filtered.value.length - 1)
  } else if (e.key === 'ArrowUp') {
    e.preventDefault()
    selectedIndex.value = Math.max(selectedIndex.value - 1, 0)
  } else if (e.key === 'Enter') {
    const item = filtered.value[selectedIndex.value]
    if (item) run(item)
  } else if (e.key === 'Escape') {
    emit('update:show', false)
  }
}

/** 分组图标 */
function groupIcon(group: string): typeof TerminalOutline {
  if (group === '服务器') return TerminalOutline
  if (group === '目录') return FolderOpenOutline
  return BuildOutline
}
</script>

<template>
  <div v-if="show" class="palette-mask" @click.self="emit('update:show', false)">
    <div class="palette">
      <n-input
        ref="inputRef"
        v-model:value="keyword"
        placeholder="搜索服务器、标签、部署方案、目录…（↑↓ 选择，回车执行，Esc 关闭）"
        size="large"
        autofocus
        @keydown="onKeydown"
        style="border-radius: 0"
      />
      <div class="palette-list">
        <div v-if="!filtered.length" class="palette-empty">没有匹配的结果</div>
        <div
          v-for="(item, i) in filtered"
          :key="item.key"
          class="palette-item"
          :class="{ selected: i === selectedIndex }"
          @click="run(item)"
          @mousemove="selectedIndex = i"
        >
          <n-icon :size="15" class="palette-icon"><component :is="groupIcon(item.group)" /></n-icon>
          <span class="palette-label">{{ item.label }}</span>
          <span v-if="item.sub" class="palette-sub">{{ item.sub }}</span>
          <span class="palette-group">{{ item.group }}</span>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.palette-mask {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.35);
  z-index: 100;
  display: flex;
  justify-content: center;
  align-items: flex-start;
  padding-top: 12vh;
}
.palette {
  width: 620px;
  max-height: 62vh;
  background: var(--bg-panel);
  border: 1px solid var(--border);
  border-radius: 8px;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  box-shadow: 0 12px 40px rgba(0, 0, 0, 0.4);
}
.palette-list {
  overflow-y: auto;
  padding: 6px;
}
.palette-empty {
  padding: 24px 0;
  text-align: center;
  color: var(--text-faint);
  font-size: 12px;
}
.palette-item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 12px;
  border-radius: 5px;
  cursor: pointer;
  font-size: 13px;
}
.palette-item.selected {
  background: var(--bg-active);
}
.palette-icon {
  color: var(--text-dim);
  flex-shrink: 0;
}
.palette-label {
  flex: 0 1 auto;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.palette-sub {
  flex: 1;
  min-width: 0;
  font-size: 11px;
  color: var(--text-faint);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.palette-group {
  flex-shrink: 0;
  font-size: 11px;
  color: var(--text-faint);
}
</style>
