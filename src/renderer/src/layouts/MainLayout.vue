<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { NDropdown, NIcon, useMessage } from 'naive-ui'
import {
  AddCircleOutline,
  CloudUploadOutline,
  CubeOutline,
  DocumentTextOutline,
  EnterOutline,
  FolderOpenOutline,
  GitNetworkOutline,
  KeyOutline,
  PlayOutline,
  ServerOutline,
  SettingsOutline,
  StatsChartOutline
} from '@vicons/ionicons5'
import type {
  ConnStatusEvent,
  DeployRunEvent,
  ForwardRuntime,
  ImportSource,
  TabInfo,
  TransferTask
} from '@shared/types'
import { useAppStore } from '../stores/app'
import { tabTitleOf, useTabsStore } from '../stores/tabs'
import { useTerminalCwdStore } from '../stores/terminal-cwd'
import { useTransfersStore } from '../stores/transfers'
import { useDeployStore } from '../stores/deploy'
import { useBatchStore } from '../stores/batch'
import { resetCwdBuffersOfServer } from '../utils/cd-track'
import { onAppEvent } from '../utils'
import ServerSidebar from '../views/servers/ServerSidebar.vue'
import ServerEditModal from '../views/servers/ServerEditModal.vue'
import SettingsModal from '../views/settings/SettingsModal.vue'
import TransfersPanel from '../views/sftp/TransfersPanel.vue'
import CommandPalette from '../components/CommandPalette.vue'
import StatusBar from '../components/StatusBar.vue'
import CredentialManager from '../components/CredentialManager.vue'
import NginxManager from '../components/NginxManager.vue'
import ToolboxDrawer from '../components/ToolboxDrawer.vue'
import AiAssistant from '../components/AiAssistant.vue'
import TerminalView from '../views/terminal/TerminalView.vue'
import SftpView from '../views/sftp/SftpView.vue'
import MonitorView from '../views/monitor/MonitorView.vue'
import ForwardView from '../views/forward/ForwardView.vue'
import DeployView from '../views/deploy/DeployView.vue'
import DockerView from '../views/docker/DockerView.vue'
import LogView from '../views/logs/LogView.vue'
import BatchView from '../views/batch/BatchView.vue'

const appStore = useAppStore()
const tabsStore = useTabsStore()
const cwdStore = useTerminalCwdStore()
const transfersStore = useTransfersStore()
const deployStore = useDeployStore()
const batchStore = useBatchStore()
const message = useMessage()

// 服务器编辑弹窗（new: null 编辑目标；groupId 预选分组）
const editTarget = ref<{ serverId: string | null; groupId: string } | null>(null)
const settingsShow = ref(false)
const credShow = ref(false)
const nginxShow = ref(false)
const transfersShow = ref(false)
const toolboxShow = ref(false)
const aiShow = ref(false)

/** 视图组件映射 */
const viewMap = {
  terminal: TerminalView,
  sftp: SftpView,
  monitor: MonitorView,
  forward: ForwardView,
  deploy: DeployView,
  docker: DockerView,
  logs: LogView,
  batch: BatchView
}

/** 最近连接过的服务器（空状态快捷入口，按最近连接时间倒序，最多 8 个） */
const recentServers = computed(() =>
  appStore.servers
    .filter((s) => s.lastConnectedAt > 0)
    .sort((a, b) => b.lastConnectedAt - a.lastConnectedAt)
    .slice(0, 8)
)

/** 连接统计（工具栏右侧显示） */
const connStat = computed(() => {
  const total = appStore.servers.length
  const connected = appStore.servers.filter((s) => appStore.connStatus[s.id] === 'connected').length
  return { total, connected }
})

// ============ 会话导入（工具栏） ============

async function importFrom(source: ImportSource): Promise<void> {
  const files =
    source === 'xshell'
      ? await window.api.openFilePicker({ title: '选择 Xshell 会话文件（可多选 .xsh）', multiple: true })
      : await window.api.openFilePicker({ title: '选择 FinalShell 的 connections.json' })
  if (!files.length) return
  const r = await window.api.importSessions({ source, files })
  await appStore.load()
  if (r.count > 0) {
    message.success(`已导入 ${r.count} 台（分组「${r.groupName}」，密码需编辑补填）`)
  } else {
    message.warning(`未导入任何连接${r.errors.length ? `：${r.errors[0]}` : ''}`)
  }
}

const importMenuOptions = [
  { label: '从 Xshell 导入（.xsh 文件）', key: 'xshell' },
  { label: '从 FinalShell 导入（connections.json）', key: 'finalshell' }
]

function onImportMenuAction(key: string): void {
  void importFrom(key as ImportSource)
}

/** 会话持久化键 */
const TABS_KEY = 'yst:tabs'

/** 全局事件退订集合（MainLayout 常驻，仍保留规范清理，便于 HMR/测试卸载） */
const appUnsubs: Array<() => void> = []

onMounted(async () => {
  // 先同步注册全局事件：配置加载失败时后续实时状态/进度仍能工作
  appUnsubs.push(
    onAppEvent('conn:status', (e: ConnStatusEvent) => {
      appStore.applyConnStatus(e)
      // 连接建立/重连成功后终端都是新 shell（从 home 出发），目录跟踪回到初始状态
      if (e.status === 'connected') {
        cwdStore.resetServer(e.serverId)
        resetCwdBuffersOfServer(e.serverId)
      }
    }),
    onAppEvent('sftp:progress', (t: TransferTask) => {
      transfersStore.apply(t)
      if (appStore.settings.notifyOnDone && (t.status === 'done' || t.status === 'failed')) {
        try {
          new Notification(t.status === 'done' ? `下载/上传完成：${t.fileName}` : `传输失败：${t.fileName}`)
        } catch {
          /* 通知不可用时忽略 */
        }
      }
    }),
    onAppEvent('forward:runtime', (rt: ForwardRuntime) => appStore.applyForwardRuntime(rt)),
    onAppEvent('deploy:progress', (e: DeployRunEvent) => deployStore.apply(e)),
    onAppEvent('batch:progress', (e) => batchStore.apply(e))
  )

  // 并行加载配置/传输/历史，单项失败不阻断其它初始化（stderr 留痕便于排查）
  const [cfgRes] = await Promise.allSettled([
    appStore.load(),
    transfersStore.init(),
    deployStore.loadLastRuns()
  ])
  if (cfgRes.status === 'rejected') {
    console.error('加载配置失败', cfgRes.reason)
    message.error('加载配置失败，请重启应用重试')
  }

  // 恢复上次会话（仅在配置可用时）
  if (cfgRes.status === 'fulfilled' && appStore.settings.restoreTabs && !tabsStore.tabs.length) {
    try {
      const saved = JSON.parse(localStorage.getItem(TABS_KEY) ?? '[]') as Array<{
        tabType: TabInfo['tabType']
        serverId: string
        execCommand?: string
        title?: string
        pinned?: boolean
      }>
      for (const t of saved.slice(0, 20)) {
        const isGlobal = t.tabType === 'forward' || t.tabType === 'deploy' || t.tabType === 'batch'
        if (isGlobal || appStore.servers.some((s) => s.id === t.serverId)) {
          // 不 await：离线服务器要等 15s 握手超时，串行等待会让后面的标签迟迟不出现
          void tabsStore.open(
            t.serverId,
            t.tabType,
            t.execCommand || t.pinned ? { execCommand: t.execCommand, title: t.title, pinned: t.pinned } : undefined
          )
        }
      }
    } catch {
      /* 记录损坏则忽略 */
    }
  }
})

// 标签变化时持久化（供下次启动恢复；容器终端要带 execCommand/标题，固定状态也要保留）
watch(
  () =>
    tabsStore.tabs.map((t) => ({
      tabType: t.tabType,
      serverId: t.serverId,
      execCommand: t.execCommand,
      title: t.execCommand ? t.title : undefined,
      pinned: !!t.pinned
    })),
  (v) => localStorage.setItem(TABS_KEY, JSON.stringify(v)),
  { deep: true }
)

// ============ 命令面板（Ctrl+Shift+P） ============

const paletteShow = ref(false)

function onGlobalKeydown(e: KeyboardEvent): void {
  if (e.ctrlKey && e.shiftKey && e.code === 'KeyP') {
    e.preventDefault()
    paletteShow.value = !paletteShow.value
  }
}
window.addEventListener('keydown', onGlobalKeydown)
onUnmounted(() => {
  window.removeEventListener('keydown', onGlobalKeydown)
  for (const u of appUnsubs) u()
  appUnsubs.length = 0
})

/** 命令面板的全局动作 */
function onPaletteAction(key: 'new-server' | 'settings' | 'transfers' | 'toggle-theme' | 'toolbox' | 'ai'): void {
  switch (key) {
    case 'new-server':
      editTarget.value = { serverId: null, groupId: '' }
      break
    case 'settings':
      settingsShow.value = true
      break
    case 'transfers':
      transfersShow.value = true
      break
    case 'toolbox':
      toolboxShow.value = true
      break
    case 'ai':
      aiShow.value = true
      break
    case 'toggle-theme':
      void (async () => {
        const cur = appStore.settings.uiTheme
        const next = cur === 'light' ? 'dark' : 'light'
        appStore.data = await window.api.saveSettings({ ...appStore.settings, uiTheme: next })
      })()
      break
  }
}

// ============ 标签拖拽排序 ============

/** 拖拽中的标签下标 / 悬停目标下标（-1 = 未在拖拽） */
const dragIndex = ref(-1)
const overIndex = ref(-1)

function onTabDragStart(e: DragEvent, index: number): void {
  dragIndex.value = index
  if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move'
}

function onTabDragOver(e: DragEvent, index: number): void {
  // 仅本栏标签发起的拖拽允许落点（侧栏服务器行等外来拖拽保持禁止光标）
  if (dragIndex.value < 0) return
  e.preventDefault()
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
  overIndex.value = index
}

function onTabDragEnd(): void {
  dragIndex.value = -1
  overIndex.value = -1
}

/** 最近一次关闭标签的时刻 */
let lastTabCloseAt = 0

/**
 * 单个关闭：400ms 内只认一次；固定标签不直接关闭（需先右键取消固定）。
 * 双击 × 的第一下关掉标签后，左侧标签会补位到同一坐标，第二下就落在新标签上——
 * 这一下必须忽略，否则会顺手关掉一个正在跑的会话。
 * 批量关闭（关闭其他/右侧/全部）直接调 tabsStore.close，不受此限制。
 */
function closeTab(id: string): void {
  if (tabsStore.tabs.find((t) => t.id === id)?.pinned) return
  const now = Date.now()
  if (now - lastTabCloseAt < 400) return
  lastTabCloseAt = now
  tabsStore.close(id)
}

function onTabDblClick(id: string): void {
  closeTab(id)
}

// ============ 标签右键菜单 ============

const tabMenu = ref({ show: false, x: 0, y: 0, index: -1 })

function onTabMenu(e: MouseEvent, index: number): void {
  tabMenu.value = { show: true, x: e.clientX, y: e.clientY, index }
}

const tabMenuOptions = computed(() => {
  const t = tabsStore.tabs[tabMenu.value.index]
  return [
    { label: t?.pinned ? '取消固定' : '固定标签', key: 'pin' },
    { type: 'divider', key: 'd-pin' },
    { label: '关闭', key: 'close', disabled: !!t?.pinned },
    { label: '关闭其他', key: 'others' },
    { label: '关闭右侧', key: 'right' },
    { label: '关闭全部', key: 'all' }
  ]
})

function onTabMenuAction(key: string): void {
  const idx = tabMenu.value.index
  tabMenu.value.show = false
  const tabs = tabsStore.tabs
  if (key === 'pin') {
    const t = tabs[idx]
    if (t) tabsStore.togglePin(t.id)
  } else if (key === 'close') {
    if (tabs[idx]) closeTab(tabs[idx].id)
  } else if (key === 'others') {
    closeTabs(tabs.filter((_, i) => i !== idx).map((x) => x.id))
  } else if (key === 'right') {
    closeTabs(tabs.slice(idx + 1).map((x) => x.id))
  } else if (key === 'all') {
    closeTabs(tabs.map((x) => x.id))
  }
}

/** 批量关闭：跳过固定标签（固定就是"别被顺手关掉"的意思） */
function closeTabs(ids: string[]): void {
  lastTabCloseAt = Date.now()
  for (const id of ids) {
    if (tabsStore.tabs.find((t) => t.id === id)?.pinned) continue
    tabsStore.close(id)
  }
}

/** 标签溢出下拉：全部标签（固定标签带标记） */
const overflowOptions = computed(() =>
  tabsStore.tabs.map((t) => ({
    label: `${t.pinned ? '📌 ' : ''}${tabTitleOf(t)}`,
    key: t.id
  }))
)

function onOverflowSelect(key: string): void {
  tabsStore.activeId = key
}
</script>

<template>
  <div class="layout">
    <!-- 自定义标题栏（右上角为系统叠加按钮区，需留白） -->
    <div class="titlebar">
      <span class="titlebar-brand">YSTerm<span class="brand-sub"> · by Yangyao</span></span>
      <span class="titlebar-drag" />
    </div>

    <!-- Xshell 式顶部工具栏 -->
    <div class="toolbar">
      <button class="tool-btn primary" @click="editTarget = { serverId: null, groupId: '' }">
        <n-icon :size="15"><AddCircleOutline /></n-icon>新建服务器
      </button>
      <n-dropdown trigger="click" :options="importMenuOptions" @select="onImportMenuAction">
        <button class="tool-btn" title="从 Xshell / FinalShell 导入会话">
          <n-icon :size="15"><EnterOutline /></n-icon>导入
        </button>
      </n-dropdown>
      <button class="tool-btn" title="端口转发 / 隧道" @click="tabsStore.open('', 'forward')">
        <n-icon :size="15"><GitNetworkOutline /></n-icon>隧道
      </button>
      <button class="tool-btn primary" title="快速部署（打包 → 上传 → 远程执行）" @click="tabsStore.open('', 'deploy')">
        <n-icon :size="15"><CloudUploadOutline /></n-icon>部署
      </button>
      <button class="tool-btn" title="跨服务器批量执行命令" @click="tabsStore.open('', 'batch')">
        <n-icon :size="15"><PlayOutline /></n-icon>批量
      </button>
      <div class="tool-sep" />
      <button class="tool-btn" title="密码库（终端里 Alt+P 快捷填充）" @click="credShow = true">
        <n-icon :size="15"><KeyOutline /></n-icon>密码库
      </button>
      <button class="tool-btn" title="设置" @click="settingsShow = true">
        <n-icon :size="15"><SettingsOutline /></n-icon>设置
      </button>
      <div class="tool-spacer" />
      <span class="tool-stat">已连接 {{ connStat.connected }}/{{ connStat.total }}</span>
    </div>

    <div class="body">
      <aside class="sidebar">
        <ServerSidebar @edit-server="(v: { serverId: string | null; groupId: string }) => (editTarget = v)" />
      </aside>

      <main class="main">
        <!-- 标签栏（标签可拖拽换位；固定标签排最前且不可直接关闭） -->
        <div class="tabbar" v-if="tabsStore.tabs.length">
          <div class="tabs">
            <div
              v-for="(t, i) in tabsStore.tabs"
              :key="t.id"
              class="tab"
              :class="{ active: t.id === tabsStore.activeId, pinned: t.pinned, 'drop-target': overIndex === i && dragIndex !== i }"
              draggable="true"
              @click="tabsStore.activeId = t.id"
              @dblclick="onTabDblClick(t.id)"
              @contextmenu.prevent="onTabMenu($event, i)"
              @dragstart="onTabDragStart($event, i)"
              @dragover="onTabDragOver($event, i)"
              @dragleave="overIndex === i && (overIndex = -1)"
              @drop.prevent="tabsStore.move(dragIndex, i)"
              @dragend="onTabDragEnd"
            >
              <span v-if="t.pinned" class="tab-pin" title="已固定（右键可取消）">📌</span>
              <span class="tab-title">{{ tabTitleOf(t) }}</span>
              <span v-if="!t.pinned" class="tab-close" @click.stop="closeTab(t.id)">×</span>
            </div>
          </div>

          <!-- 标签溢出：下拉列出全部标签 -->
          <n-dropdown v-if="tabsStore.tabs.length > 5" trigger="click" :options="overflowOptions" @select="onOverflowSelect">
            <button class="tab-more" title="全部标签">»</button>
          </n-dropdown>

          <!-- 标签栏右侧快捷入口：为当前标签的服务器打开 文件/监控/日志 -->
          <div v-if="tabsStore.activeTab?.serverId" class="tabbar-actions">
            <button class="action-btn" title="打开文件管理（SFTP 上传下载）" @click="tabsStore.open(tabsStore.activeTab!.serverId, 'sftp')">
              <n-icon :size="13" style="margin-right: 4px"><FolderOpenOutline /></n-icon>文件
            </button>
            <button class="action-btn" title="打开服务器监控" @click="tabsStore.open(tabsStore.activeTab!.serverId, 'monitor')">
              <n-icon :size="13" style="margin-right: 4px"><StatsChartOutline /></n-icon>监控
            </button>
            <button class="action-btn" title="日志跟踪（tail -F 可视化）" @click="tabsStore.open(tabsStore.activeTab!.serverId, 'logs')">
              <n-icon :size="13" style="margin-right: 4px"><DocumentTextOutline /></n-icon>日志
            </button>
            <button class="action-btn" title="Docker 容器管理" @click="tabsStore.open(tabsStore.activeTab!.serverId, 'docker')">
              <n-icon :size="13" style="margin-right: 4px"><CubeOutline /></n-icon>容器
            </button>
            <button class="action-btn" title="NGINX 可视化配置" @click="nginxShow = true">
              <n-icon :size="13" style="margin-right: 4px"><ServerOutline /></n-icon>NGINX
            </button>
          </div>
        </div>

        <!-- 视图区（终端实例由 terminalRegistry 保活，其余视图自行恢复状态） -->
        <div class="content">
          <component
            :is="viewMap[tabsStore.activeTab?.tabType ?? 'terminal']"
            v-if="tabsStore.activeTab"
            :key="tabsStore.activeTab.id"
            :tab="tabsStore.activeTab"
          />
          <div v-else class="empty">
            <div class="empty-icon">⌨</div>
            <div class="empty-tip">双击左侧服务器开始连接</div>
            <div v-if="recentServers.length" class="recent">
              <div class="recent-title">最近连接</div>
              <div class="recent-grid">
                <button
                  v-for="s in recentServers"
                  :key="s.id"
                  class="recent-card"
                  :title="`${s.username}@${s.host}`"
                  @click="tabsStore.open(s.id, 'terminal')"
                >
                  <span class="recent-name">{{ s.name }}</span>
                  <span class="recent-host">{{ s.username }}@{{ s.host }}</span>
                </button>
              </div>
            </div>
          </div>
        </div>

        <!-- 传输面板抽屉（底部状态栏在 layout 层，统一由 StatusBar 提供入口） -->
        <div class="transfers-drawer" v-if="transfersShow">
          <TransfersPanel @close="transfersShow = false" />
        </div>
      </main>
    </div>

    <CommandPalette v-model:show="paletteShow" @action="onPaletteAction" />

    <ServerEditModal
      :show="editTarget !== null"
      :server-id="editTarget?.serverId ?? null"
      :group-id="editTarget?.groupId ?? ''"
      @update:show="(v: boolean) => !v && (editTarget = null)"
      @closed="editTarget = null"
    />
    <SettingsModal v-model:show="settingsShow" />
    <CredentialManager v-model:show="credShow" />
    <NginxManager v-model:show="nginxShow" :server-id="tabsStore.activeTab?.serverId ?? ''" />
    <ToolboxDrawer v-model:show="toolboxShow" />
    <AiAssistant v-model:show="aiShow" @open-settings="settingsShow = true" />

    <n-dropdown
      placement="bottom-start"
      trigger="manual"
      :x="tabMenu.x"
      :y="tabMenu.y"
      :options="tabMenuOptions"
      :show="tabMenu.show"
      :on-clickoutside="() => (tabMenu.show = false)"
      @select="onTabMenuAction"
      @update:show="(v: boolean) => (tabMenu.show = v)"
    />

    <!-- 底部全局状态栏 -->
    <StatusBar @open-transfers="transfersShow = true" @open-toolbox="toolboxShow = true" @open-ai="aiShow = true" />
  </div>
</template>

<style scoped>
.layout {
  display: flex;
  flex-direction: column;
  height: 100%;
}
.titlebar {
  height: 34px;
  display: flex;
  align-items: center;
  background: var(--bg-panel);
  border-bottom: 1px solid var(--border);
  -webkit-app-region: drag;
  user-select: none;
}
.titlebar-brand {
  font-size: 13.5px;
  font-weight: 700;
  letter-spacing: 0.5px;
  padding: 0 16px;
  /* 一条青绿渐变光带贯穿整个标题，缓慢流动 */
  background: linear-gradient(90deg, #2f9e6a, #3fd1c7, #a8f0ea, #3fd1c7, #2f9e6a);
  background-size: 300% 100%;
  -webkit-background-clip: text;
  background-clip: text;
  color: transparent;
  animation: brand-flow 12s linear infinite;
}
/* 署名部分：同一条光带下用字重与字号做层次 */
.brand-sub {
  font-weight: 500;
  font-size: 12px;
  letter-spacing: 0.3px;
  margin-left: 4px;
}
@keyframes brand-flow {
  0% { background-position: 0% 0; }
  100% { background-position: 300% 0; }
}
.titlebar-drag {
  flex: 1;
  /* 右侧留给系统窗口按钮（titleBarOverlay 绘制） */
  margin-right: 150px;
}
.toolbar {
  display: flex;
  align-items: center;
  gap: 4px;
  height: 40px;
  padding: 0 10px;
  background: var(--bg-panel);
  border-bottom: 1px solid var(--border);
}
.tool-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  background: transparent;
  border: none;
  color: var(--text-dim);
  font-size: 12.5px;
  padding: 6px 12px;
  border-radius: 5px;
  cursor: pointer;
  white-space: nowrap;
}
.tool-btn:hover {
  background: var(--border);
  color: #fff;
}
.tool-btn.primary {
  color: var(--primary-bright);
}
.tool-btn.primary:hover {
  color: var(--primary-bright);
  background: rgba(24, 160, 88, 0.12);
}
.tool-sep {
  width: 1px;
  height: 18px;
  background: var(--border);
  margin: 0 4px;
}
.tool-spacer {
  flex: 1;
}
.tool-stat {
  font-size: 11px;
  color: var(--text-faint);
}
.body {
  flex: 1;
  display: flex;
  min-height: 0;
}
.sidebar {
  width: 250px;
  min-width: 250px;
  background: var(--bg-panel);
  border-right: 1px solid var(--border);
  display: flex;
  flex-direction: column;
}
.main {
  flex: 1;
  display: flex;
  flex-direction: column;
  position: relative;
  min-width: 0;
}
.tabbar {
  display: flex;
  align-items: center;
  background: var(--bg-panel);
  border-bottom: 1px solid var(--border);
  min-height: 34px;
}
/* 标签多时横向滚动（隐藏滚动条，靠拖拽和「»」下拉找标签） */
.tabs {
  display: flex;
  flex: 1;
  min-width: 0;
  overflow-x: auto;
  scrollbar-width: none;
}
.tabs::-webkit-scrollbar {
  display: none;
}
.tab {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 0 10px 0 12px;
  border-right: 1px solid var(--border);
  cursor: pointer;
  font-size: 12px;
  color: var(--text-dim);
  white-space: nowrap;
  user-select: none;
  flex-shrink: 0;
}
/* 固定标签：左侧一道主色标记，标题后无关闭按钮 */
.tab.pinned {
  background: rgba(24, 160, 88, 0.07);
  box-shadow: inset 2px 0 0 var(--primary);
}
.tab.pinned.active {
  box-shadow: inset 2px 0 0 var(--primary), inset 0 2px 0 var(--primary);
}
.tab-pin {
  font-size: 10px;
  line-height: 1;
  flex-shrink: 0;
}
/* 标签溢出下拉按钮 */
.tab-more {
  flex-shrink: 0;
  width: 26px;
  height: 26px;
  margin: 0 2px;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--text-faint);
  font-size: 14px;
  cursor: pointer;
}
.tab-more:hover {
  background: var(--bg-hover);
  color: var(--text);
}
.tab.active {
  background: var(--bg);
  color: var(--text);
  box-shadow: inset 0 2px 0 var(--primary);
}
/* 拖拽换位：悬停目标左缘亮条提示落点 */
.tab.drop-target {
  box-shadow: inset 2px 0 0 var(--primary-bright);
}
.tab.active.drop-target {
  box-shadow: inset 2px 0 0 var(--primary-bright), inset 0 2px 0 var(--primary);
}
.tab-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  border-radius: 3px;
  font-size: 13px;
  color: var(--text-dim);
}
.tab-close:hover {
  background: #333842;
  color: #fff;
}
.tabbar-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 0 8px;
  flex-shrink: 0;
}
.action-btn {
  background: var(--bg-hover);
  border: 1px solid var(--border);
  color: var(--text-dim);
  border-radius: 4px;
  font-size: 12px;
  padding: 3px 10px;
  cursor: pointer;
  white-space: nowrap;
}
.action-btn:hover {
  background: var(--border);
  color: #fff;
}
.content {
  flex: 1;
  position: relative;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}
.empty {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  color: var(--text-faint);
}
.empty-icon {
  font-size: 42px;
}
.empty-tip {
  font-size: 13px;
}
/* 最近连接快捷卡片（空状态一键连接） */
.recent {
  margin-top: 18px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
}
.recent-title {
  font-size: 11px;
  color: var(--text-faint);
}
.recent-grid {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 10px;
  max-width: 520px;
}
.recent-card {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 3px;
  padding: 10px 14px;
  min-width: 150px;
  background: var(--bg-panel);
  border: 1px solid var(--border);
  border-radius: 6px;
  cursor: pointer;
  transition: border-color 0.15s, background 0.15s;
}
.recent-card:hover {
  background: var(--bg-hover);
  border-color: var(--primary);
}
.recent-name {
  font-size: 13px;
  color: var(--text);
}
.recent-host {
  font-size: 11px;
  color: var(--text-faint);
}
.transfers-drawer {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 240px;
  background: var(--bg-panel);
  border-top: 1px solid var(--border);
  z-index: 10;
}
</style>
