<script setup lang="ts">
import { computed, h, ref } from 'vue'
import { NDropdown, NIcon, NInput, NEmpty, useDialog, useMessage } from 'naive-ui'
import type { Component } from 'vue'
import {
  AddCircleOutline,
  AddOutline,
  CreateOutline,
  CubeOutline,
  DuplicateOutline,
  FolderOpenOutline,
  LogOutOutline,
  PlayOutline,
  StarOutline,
  StatsChartOutline,
  TerminalOutline,
  TrashOutline
} from '@vicons/ionicons5'
import type { ServerConfig } from '@shared/types'
import { useAppStore } from '../../stores/app'
import { useTabsStore } from '../../stores/tabs'

const emit = defineEmits<{
  (e: 'edit-server', v: { serverId: string | null; groupId: string }): void
}>()

const appStore = useAppStore()
const tabsStore = useTabsStore()
const dialog = useDialog()
const message = useMessage()

const keyword = ref('')

/** 颜色标记预设（运维习惯：绿=生产、红=核心库、橙=构建/测试、蓝=网关、灰=备用） */
const COLOR_PRESETS = [
  { label: '绿 · 生产', value: '#18a058' },
  { label: '红 · 核心', value: '#cf222e' },
  { label: '橙 · 构建/测试', value: '#d97706' },
  { label: '蓝 · 网关', value: '#2f6fed' },
  { label: '灰 · 备用', value: '#8b949e' },
  { label: '清除标记', value: '' }
]

/** 收藏的服务器（侧栏顶部独立区域；搜索时不出收藏区，避免同一台出现两次） */
const favorites = computed(() =>
  keyword.value.trim() ? [] : appStore.servers.filter((s) => s.favorite && matchServer(s))
)

/** 保存服务器的局部字段（收藏 / 颜色）；IPC 前转普通对象 */
async function patchServer(s: ServerConfig, patch: Partial<ServerConfig>): Promise<void> {
  const plain = JSON.parse(JSON.stringify(s)) as ServerConfig
  appStore.data = await window.api.saveServer({ server: { ...plain, ...patch } })
}

function toggleFavorite(s: ServerConfig): void {
  void patchServer(s, { favorite: !s.favorite })
}

/** 分组折叠状态 */
const collapsed = ref<Record<string, boolean>>({})

/** 关键字过滤（名称/主机/备注） */
function matchServer(s: ServerConfig): boolean {
  if (!keyword.value) return true
  const k = keyword.value.toLowerCase()
  return (
    s.name.toLowerCase().includes(k) ||
    s.host.toLowerCase().includes(k) ||
    (s.remark ?? '').toLowerCase().includes(k)
  )
}

/** 分组列表 + 未分组伪分组，附带组内服务器 */
const groupList = computed(() => {
  const groups = appStore.groups
    .slice()
    .sort((a, b) => a.order - b.order)
    .map((g) => ({ id: g.id, name: g.name, servers: appStore.servers.filter((s) => s.groupId === g.id && matchServer(s)) }))
  const ungrouped = appStore.servers.filter((s) => !s.groupId && matchServer(s))
  if (ungrouped.length) groups.push({ id: '', name: '未分组', servers: ungrouped })
  return groups.filter((g) => g.servers.length || !keyword.value)
})

/** 状态指示点颜色 */
function dotColor(serverId: string): string {
  const st = appStore.connStatus[serverId] ?? 'disconnected'
  if (st === 'connected') return '#18a058'
  if (st === 'connecting' || st === 'reconnecting') return '#f0a020'
  if (st === 'error') return '#d03050'
  return '#5b6270'
}

function statusText(serverId: string): string {
  const st = appStore.connStatus[serverId] ?? 'disconnected'
  const map: Record<string, string> = {
    connected: '已连接',
    connecting: '连接中…',
    reconnecting: '重连中…',
    error: `连接失败：${appStore.connError[serverId] ?? ''}`,
    disconnected: '未连接'
  }
  return map[st]
}

// ============ 右键菜单 ============

const dropdown = ref({ show: false, x: 0, y: 0, server: null as ServerConfig | null, group: '' })

function onServerMenu(e: MouseEvent, s: ServerConfig): void {
  dropdown.value = { show: true, x: e.clientX, y: e.clientY, server: s, group: '' }
}

function onGroupMenu(e: MouseEvent, groupId: string): void {
  dropdown.value = { show: true, x: e.clientX, y: e.clientY, server: null, group: groupId }
}

/** 菜单项图标渲染器 */
const mi = (Ic: Component) => (): ReturnType<typeof h> => h(NIcon, null, { default: () => h(Ic) })

const menuOptions = computed(() => {
  if (dropdown.value.server) {
    const s = dropdown.value.server
    const connected = appStore.connStatus[s.id] === 'connected'
    return [
      { label: '打开终端', key: 'terminal', icon: mi(TerminalOutline) },
      { label: 'SFTP 文件', key: 'sftp', icon: mi(FolderOpenOutline) },
      { label: '服务器监控', key: 'monitor', icon: mi(StatsChartOutline) },
      { label: 'Docker 容器', key: 'docker', icon: mi(CubeOutline) },
      { type: 'divider', key: 'd1' },
      {
        label: s.favorite ? '取消收藏' : '收藏（置顶）',
        key: 'favorite',
        icon: mi(StarOutline)
      },
      {
        label: '颜色标记',
        key: 'color',
        children: COLOR_PRESETS.map((c) => ({
          label: `${c.value === s.color ? '● ' : ''}${c.label}`,
          key: `color:${c.value}`
        }))
      },
      { type: 'divider', key: 'd2' },
      { label: '复制为新服务器', key: 'duplicate', icon: mi(DuplicateOutline) },
      { type: 'divider', key: 'd3' },
      { label: '编辑', key: 'edit', icon: mi(CreateOutline) },
      {
        label: connected ? '断开连接' : '连接',
        key: connected ? 'disconnect' : 'connect',
        icon: mi(connected ? LogOutOutline : PlayOutline)
      },
      { label: '删除', key: 'delete', icon: mi(TrashOutline) }
    ]
  }
  return [
    { label: '新建服务器', key: 'add', icon: mi(AddCircleOutline) },
    { label: '重命名分组', key: 'rename', icon: mi(CreateOutline) },
    { label: '删除分组', key: 'deleteGroup', icon: mi(TrashOutline) }
  ]
})


async function onMenuAction(key: string): Promise<void> {
  const d = dropdown.value
  dropdown.value.show = false
  const s = d.server
  if (s) {
    if (key === 'favorite') {
      toggleFavorite(s)
      return
    }
    if (key.startsWith('color:')) {
      void patchServer(s, { color: key.slice(6) || undefined })
      return
    }
    switch (key) {
      case 'terminal':
      case 'sftp':
      case 'monitor':
      case 'docker':
        void tabsStore.open(s.id, key)
        break
      case 'edit':
        emit('edit-server', { serverId: s.id, groupId: s.groupId })
        break
      case 'connect':
        void window.api.connect({ id: s.id }).catch(() => undefined)
        break
      case 'disconnect':
        tabsStore.closeAllOfServer(s.id)
        void window.api.disconnect({ id: s.id })
        break
      case 'duplicate': {
        // 克隆配置为新服务器（同机 DPAPI 密文可直接复用），名称加“副本”后缀
        const copy: ServerConfig = {
          ...s,
          id: `s-${Date.now()}`,
          name: `${s.name} 副本`,
          createdAt: Date.now(),
          lastConnectedAt: 0
        }
        appStore.data = await window.api.saveServer({ server: copy })
        break
      }
      case 'delete':
        confirmDeleteServer(s)
        break
    }
    return
  }
  // 分组菜单
  switch (key) {
    case 'add':
      emit('edit-server', { serverId: null, groupId: d.group })
      break
    case 'rename':
      renameGroup(d.group)
      break
    case 'deleteGroup':
      deleteGroup(d.group)
      break
  }
}

// ============ 空白处右键菜单（常用入口） ============

const blankMenu = ref({ show: false, x: 0, y: 0 })
const blankMenuOptions = [
  { label: '新建服务器', key: 'newServer', icon: mi(AddCircleOutline) },
  { label: '新建分组', key: 'newGroup', icon: mi(AddOutline) }
]

function onBlankMenu(e: MouseEvent): void {
  blankMenu.value = { show: true, x: e.clientX, y: e.clientY }
}

function onBlankMenuAction(key: string): void {
  blankMenu.value.show = false
  if (key === 'newServer') emit('edit-server', { serverId: null, groupId: '' })
  else if (key === 'newGroup') addGroup()
}

// ============ 拖拽服务器到分组 ============

/** 拖拽悬停高亮的分组（未分组用哨兵 __ungrouped，空串表示无悬停） */
const dragOverGroup = ref('')

function onServerDragStart(e: DragEvent, s: ServerConfig): void {
  e.dataTransfer?.setData('application/x-yst-server', s.id)
  if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move'
}

/** 放下：把服务器移入目标分组 */
async function onDropToGroup(e: DragEvent, rawGroup: string): Promise<void> {
  e.preventDefault()
  dragOverGroup.value = ''
  const id = e.dataTransfer?.getData('application/x-yst-server')
  if (!id) return
  const groupId = rawGroup === '__ungrouped' ? '' : rawGroup
  const s = appStore.servers.find((x) => x.id === id)
  if (!s || s.groupId === groupId) return
  appStore.data = await window.api.saveServer({ server: { ...s, groupId } })
}

function onGroupDragOver(e: DragEvent, rawGroup: string): void {
  e.preventDefault()
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
  dragOverGroup.value = rawGroup
}
function confirmDeleteServer(s: ServerConfig): void {
  dialog.warning({
    title: '删除服务器',
    content: `确定删除「${s.name}」？相关转发规则会一并删除。`,
    positiveText: '删除',
    negativeText: '取消',
    onPositiveClick: async () => {
      tabsStore.closeAllOfServer(s.id)
      appStore.data = await window.api.deleteServer({ id: s.id })
    }
  })
}

/** 分组重命名（弹输入；输入先落在草稿里，点确定才保存，取消不留痕） */
function renameGroup(groupId: string): void {
  const g = appStore.groups.find((x) => x.id === groupId)
  if (!g) return
  const nameRef = { value: g.name }
  dialog.info({
    title: '重命名分组',
    content: () =>
      h(NInput, {
        defaultValue: g.name,
        onInput: (v: string) => (nameRef.value = v),
        autofocus: true
      }),
    positiveText: '确定',
    onPositiveClick: async () => {
      const name = nameRef.value.trim()
      if (!name || name === g.name) return
      appStore.data = await window.api.saveGroup({ id: g.id, name, order: g.order })
    }
  })
}

/** 删除分组（服务器移到未分组） */
function deleteGroup(groupId: string): void {
  dialog.warning({
    title: '删除分组',
    content: '分组下的服务器会移到「未分组」，不会删除服务器。',
    positiveText: '删除',
    negativeText: '取消',
    onPositiveClick: async () => {
      appStore.data = await window.api.deleteGroup({ id: groupId })
    }
  })
}

/** 新建分组 */
async function addGroup(): Promise<void> {
  newGroupName.value = ''
  dialog.info({
    title: '新建分组',
    content: () => h(NInput, { placeholder: '分组名称', defaultValue: '', onInput: (v: string) => (newGroupName.value = v) }),
    positiveText: '确定',
    onPositiveClick: async () => {
      const name = newGroupName.value.trim()
      if (!name) return
      const order = appStore.groups.length + 1
      try {
        appStore.data = await window.api.saveGroup({
          id: `g-${Date.now()}`,
          name,
          order
        })
      } catch (e) {
        message.error(`创建分组失败：${String(e)}`)
      }
    }
  })
}
const newGroupName = ref('')
</script>

<template>
  <div class="sidebar-root">
    <div class="search">
      <n-input v-model:value="keyword" size="small" placeholder="搜索服务器" clearable />
    </div>
    <div class="tree" @contextmenu.prevent.stop="onBlankMenu">
      <n-empty v-if="!appStore.servers.length" description="还没有服务器（右键空白处新建）" size="small" style="margin-top: 40px" />
      <!-- 收藏区：常用机器置顶（搜索时不显示，避免与分组结果重复） -->
      <div v-if="favorites.length" class="fav-group">
        <div class="group-header fav-head">
          <span class="group-name">★ 收藏</span>
          <span class="group-count">{{ favorites.length }}</span>
        </div>
        <div
          v-for="s in favorites"
          :key="'fav-' + s.id"
          class="server-row"
          :title="`${s.host}:${s.port} · ${statusText(s.id)}`"
          @dblclick="tabsStore.open(s.id, 'terminal')"
          @contextmenu.prevent.stop="onServerMenu($event, s)"
        >
          <span v-if="s.color" class="mark" :style="{ background: s.color }" />
          <span class="dot" :style="{ background: dotColor(s.id) }" />
          <span class="server-name">{{ s.name }}</span>
          <span class="server-host">{{ s.host }}</span>
          <span class="star on" title="取消收藏" @click.stop="toggleFavorite(s)">★</span>
        </div>
      </div>

      <div v-for="g in groupList" :key="g.id || '__ungrouped'" class="group">
        <div
          class="group-header"
          :class="{ 'drop-target': dragOverGroup === (g.id || '__ungrouped') && dragOverGroup }"
          @contextmenu.prevent.stop="onGroupMenu($event, g.id)"
          @click="collapsed[g.id] = !collapsed[g.id]"
          @dragover="onGroupDragOver($event, g.id || '__ungrouped')"
          @dragleave="dragOverGroup = ''"
          @drop="onDropToGroup($event, g.id || '__ungrouped')"
        >
          <span class="arrow" :class="{ open: !collapsed[g.id] }">▸</span>
          <span class="group-name">{{ g.name }}</span>
          <span class="group-count">{{ g.servers.length }}</span>
        </div>
        <div v-show="!collapsed[g.id]">
          <div
            v-for="s in g.servers"
            :key="s.id"
            class="server-row"
            draggable="true"
            :title="`${s.host}:${s.port} · ${statusText(s.id)}（可拖入其他分组）`"
            @dblclick="tabsStore.open(s.id, 'terminal')"
            @contextmenu.prevent.stop="onServerMenu($event, s)"
            @dragstart="onServerDragStart($event, s)"
          >
            <span v-if="s.color" class="mark" :style="{ background: s.color }" />
            <span class="dot" :style="{ background: dotColor(s.id) }" />
            <span class="server-name">{{ s.name }}</span>
            <span class="server-host">{{ s.host }}</span>
            <span class="star" :class="{ on: s.favorite }" :title="s.favorite ? '取消收藏' : '收藏（置顶）'" @click.stop="toggleFavorite(s)">
              {{ s.favorite ? '★' : '☆' }}
            </span>
          </div>
        </div>
      </div>
    </div>

    <n-dropdown
      placement="bottom-start"
      trigger="manual"
      :x="dropdown.x"
      :y="dropdown.y"
      :options="menuOptions"
      :show="dropdown.show"
      :on-clickoutside="() => (dropdown.show = false)"
      @select="onMenuAction"
      @update:show="(v: boolean) => (dropdown.show = v)"
    />

    <!-- 空白处右键：常用入口 -->
    <n-dropdown
      placement="bottom-start"
      trigger="manual"
      :x="blankMenu.x"
      :y="blankMenu.y"
      :options="blankMenuOptions"
      :show="blankMenu.show"
      :on-clickoutside="() => (blankMenu.show = false)"
      @select="onBlankMenuAction"
      @update:show="(v: boolean) => (blankMenu.show = v)"
    />
  </div>
</template>

<style scoped>
.sidebar-root {
  display: flex;
  flex-direction: column;
  height: 100%;
}
.search {
  padding: 0 10px 8px;
}
.tree {
  flex: 1;
  overflow-y: auto;
  padding: 0 6px;
}
.group-header {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 5px 6px;
  cursor: pointer;
  border-radius: 4px;
  color: var(--text-dim);
  user-select: none;
}
.group-header:hover {
  background: var(--bg-hover);
}
/* 拖拽服务器悬停到分组时的投放提示 */
.group-header.drop-target {
  background: linear-gradient(90deg, rgba(24, 160, 88, 0.2), rgba(24, 160, 88, 0.05));
  box-shadow: inset 0 0 0 1px var(--primary);
  transition: background 0.15s ease, box-shadow 0.15s ease;
}
.server-row[draggable='true'] {
  cursor: grab;
}
.arrow {
  font-size: 10px;
  transition: transform 0.15s;
  color: var(--text-faint);
}
.arrow.open {
  transform: rotate(90deg);
}
.group-name {
  flex: 1;
  font-size: 12px;
}
.group-count {
  font-size: 11px;
  color: var(--text-faint);
}
.server-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 6px 5px 22px;
  border-radius: 4px;
  cursor: pointer;
  user-select: none;
}
.server-row {
  transition: background 0.12s ease, padding-left 0.12s ease;
}
.server-row:hover {
  background: var(--bg-hover);
  padding-left: 26px;
}
/* 已连接状态点柔光 */
.dot[style*='rgb(24, 160, 88)'] {
  box-shadow: 0 0 5px rgba(24, 160, 88, 0.7);
}
.dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex-shrink: 0;
}
.dot[style*='#f0a020'] {
  animation: pulse 1.2s infinite;
}
@keyframes pulse {
  50% {
    opacity: 0.4;
  }
}
.server-name {
  font-size: 13px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.server-host {
  font-size: 11px;
  color: var(--text-faint);
  margin-left: auto;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 45%;
}

/* ===== 收藏区与颜色标记 ===== */
.fav-group {
  padding-bottom: 4px;
  margin-bottom: 4px;
  border-bottom: 1px dashed var(--border);
}
.fav-head {
  cursor: default;
}
.fav-group .server-row {
  padding-left: 6px;
}
.fav-group .server-row:hover {
  padding-left: 10px;
}
/* 颜色标记：服务器行左侧的细竖条 */
.mark {
  width: 2px;
  height: 14px;
  border-radius: 1px;
  flex-shrink: 0;
  margin-left: -4px;
}
/* 星标：悬停出现，收藏后常显 */
.star {
  width: 12px;
  flex-shrink: 0;
  text-align: center;
  font-size: 11px;
  line-height: 1;
  color: var(--text-faint);
  opacity: 0;
  transition: opacity 0.12s;
  cursor: pointer;
}
.server-row:hover .star,
.star.on {
  opacity: 1;
}
.star.on {
  color: #d9a400;
}
</style>
