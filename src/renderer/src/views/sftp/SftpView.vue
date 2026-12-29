<script lang="ts">
import type { FileEntry } from '@shared/types'

/**
 * 每个服务器的浏览状态（标签切回时保留）。
 * 必须放普通 script 做模块级：放 script setup 里每次挂载都是新的 Map，“切回保留目录”从不生效。
 */
/** 目录来源：跟随终端 / 恢复上次浏览 / 自己导航 */
type SftpSource = 'terminal' | 'restored' | 'manual'

interface SftpState {
  cwd: string
  entries: FileEntry[]
  loading: boolean
  pathHistory: string[]
  /** 面板离开时终端目录的变化计数（回来时不同才跟随终端跳转） */
  dirVersion: number
  /** 当前目录的来源（地址栏上标出来，便于判断"跟没跟"） */
  source: SftpSource
}
const states = new Map<string, SftpState>()
</script>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import {
  NButton,
  NDataTable,
  NDropdown,
  NIcon,
  NInput,
  useDialog,
  useMessage
} from 'naive-ui'
import type { DataTableColumns, DataTableRowKey } from 'naive-ui'
import { h } from 'vue'
import { DocumentOutline, EyeOffOutline, EyeOutline, FolderOutline, LinkOutline, PencilOutline } from '@vicons/ionicons5'
import type { TabInfo } from '@shared/types'
import { useAppStore } from '../../stores/app'
import { useTerminalCwdStore } from '../../stores/terminal-cwd'
import { useNavStore } from '../../stores/nav'
import { useTabsStore } from '../../stores/tabs'
import { formatBytes, formatTime, onAppEvent } from '../../utils'
import RemoteFileEditor from './RemoteFileEditor.vue'

const props = defineProps<{ tab: TabInfo }>()

const appStore = useAppStore()
const cwdStore = useTerminalCwdStore()
const navStore = useNavStore()
const tabsStore = useTabsStore()
const message = useMessage()
const dialog = useDialog()

const state = reactive<SftpState>({ cwd: '/', entries: [], loading: false, pathHistory: [], dirVersion: 0, source: 'manual' })

/** 选中的行（文件名） */
const checked = ref<DataTableRowKey[]>([])

/** 上传拖拽浮层 */
const dragOver = ref(false)

/** 隐藏文件开关（dot 开头，本地持久化；默认显示） */
const showHidden = ref(localStorage.getItem('yst:showHidden') !== '0')
const filteredEntries = computed(() =>
  showHidden.value ? state.entries : state.entries.filter((e) => !e.name.startsWith('.'))
)

function toggleHidden(): void {
  showHidden.value = !showHidden.value
  localStorage.setItem('yst:showHidden', showHidden.value ? '1' : '0')
}

/** 面包屑分段（label 首尾相接拼出完整路径：根段 "/" + 一级名 + 其余段前导 "/"，避免双斜杠） */
const crumbs = computed(() => {
  const parts = state.cwd.split('/').filter(Boolean)
  const out = [{ name: '/', path: '/', label: '/' }]
  let acc = ''
  for (const [i, p] of parts.entries()) {
    acc += '/' + p
    out.push({ name: p, path: acc, label: i === 0 ? p : '/' + p })
  }
  return out
})

/** 路径栏编辑态（切换为输入框手动输入目录） */
const pathEditing = ref(false)
const pathDraft = ref('')
const pathInputEl = ref<HTMLInputElement | null>(null)

/** 规范化路径：反斜杠转正斜杠、合并重复斜杠、补根前缀、去尾部斜杠 */
function normalizePath(path: string): string {
  let p = path.trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/')
  if (!p.startsWith('/')) p = '/' + p
  if (p.length > 1) p = p.replace(/\/+$/, '')
  return p
}

/** 进入路径编辑态：输入框预填当前路径并全选 */
async function startEditPath(): Promise<void> {
  if (pathEditing.value) return
  pathDraft.value = state.cwd
  pathEditing.value = true
  await nextTick()
  pathInputEl.value?.focus()
  pathInputEl.value?.select()
}

/** 路径栏空白处点击：非编辑态才进入编辑 */
function onPathbarClick(): void {
  if (!pathEditing.value) void startEditPath()
}

/** 提交输入的路径（Enter），非法目录由 load 报错且保持原目录 */
function submitPath(): void {
  const raw = pathDraft.value.trim()
  pathEditing.value = false
  if (!raw) return
  void load(normalizePath(raw))
}

/** 取消编辑（Esc） */
function cancelPath(): void {
  pathEditing.value = false
}

/** 列定义 */
const columns = computed<DataTableColumns<FileEntry>>(() => [
  { type: 'selection' },
  {
    title: '名称',
    key: 'name',
    sortable: (a: FileEntry, b: FileEntry) => a.name.localeCompare(b.name),
    render: (row) =>
      h('span', { class: 'file-name' }, [
        h(
          NIcon,
          {
            size: 16,
            class: 'file-icon',
            color: row.fileType === 'dir' ? '#f0a020' : row.fileType === 'link' ? '#3fd1c7' : '#9aa0ab'
          },
          {
            default: () =>
              h(row.fileType === 'dir' ? FolderOutline : row.fileType === 'link' ? LinkOutline : DocumentOutline)
          }
        ),
        h('span', null, row.name),
        row.fileType === 'link' && row.symlinkTarget
          ? h('span', { class: 'link-target' }, ` -> ${row.symlinkTarget}`)
          : null
      ])
  },
  {
    title: '大小',
    key: 'size',
    width: 110,
    render: (row) => (row.fileType === 'dir' ? '-' : formatBytes(row.size))
  },
  { title: '修改时间', key: 'mtime', width: 150, render: (row) => formatTime(row.mtime) },
  { title: '权限', key: 'permissions', width: 110 }
])

/**
 * 把当前浏览状态存档（切回标签/卸载时恢复用）
 */
function saveState(): void {
  states.set(props.tab.serverId, {
    cwd: state.cwd,
    entries: state.entries,
    loading: false,
    pathHistory: [...state.pathHistory],
    dirVersion: cwdStore.versionOf(props.tab.serverId),
    source: state.source
  })
}

/**
 * 加载目录列表，成功返回 true。
 * silent=true 时失败不弹提示（跟随终端目录却打不开，就静默留在原目录）。
 * 连续切换目录时，迟到的旧响应直接丢弃（否则慢请求会覆盖后来导航到的目录）。
 */
let loadSeq = 0
async function load(path: string, pushHistory = true, silent = false, source: SftpSource = state.source): Promise<boolean> {
  const my = ++loadSeq
  const target = normalizePath(path)
  state.loading = true
  try {
    const entries = await window.api.sftpList({ serverId: props.tab.serverId, path: target })
    if (!alive || my !== loadSeq) return false
    state.cwd = target
    state.entries = entries
    // 目录切换后只保留仍存在且可见的勾选（避免旧勾选指向别的目录的同名文件）
    checked.value = checked.value.filter((n) => entries.some((e) => e.name === n))
    if (pushHistory) state.pathHistory.push(target)
    state.source = source
    saveState()
    loadedOnce = true
    return true
  } catch (e) {
    if (alive && my === loadSeq && !silent) message.error(`读取目录失败：${String(e)}`)
    return false
  } finally {
    if (alive && my === loadSeq) state.loading = false
  }
}

/** 来源标签的悬停说明：正常解释含义；未跟随时给出终端报告的目录与来源，方便定位 */
const SRC_SOURCE_LABEL: Record<string, string> = { title: 'shell 标题', osc7: 'OSC 7', cd: '命令解析' }
const srcTagTitle = computed(() => {
  const known = cwdStore.currentDirOf(props.tab.serverId)
  const from = known?.source ? SRC_SOURCE_LABEL[known.source] : undefined
  const report = `终端报告：${known?.dir ?? '未知'}（来源：${from ?? '未知（终端没有可识别的目录信息）'}）`
  const prefix = state.source === 'terminal' ? '本目录跟随终端当前路径。' : `当前目录是${state.source === 'restored' ? '上次离开时浏览的' : '手动导航的'}。`
  return prefix + report
})

/** 视图存活标志（卸载后忽略迟到的事件与响应） */
let alive = true
/** 本次挂载是否成功加载过目录（没有就卸载时不覆盖记住的状态，避免把默认 '/' 写进去） */
let loadedOnce = false

// 已挂载时收到导航请求：直接跳过去（命令面板「在文件面板打开」）
watch(
  () => navStore.sftpPath,
  () => {
    if (!alive) return
    const path = navStore.consumeSftp(props.tab.serverId)
    if (path) void load(path, true, true, 'manual')
  }
)

onMounted(async () => {
  // 先订阅再发请求：加载期间被切走，卸载时也能退订（否则这个实例永远收事件）
  unsubs.push(
    onAppEvent('sftp:progress', (t) => {
      if (!alive || t.serverId !== props.tab.serverId) return
      if (t.status !== 'done' && t.status !== 'failed') return
      if (refreshTimer) clearTimeout(refreshTimer)
      refreshTimer = setTimeout(() => {
        refreshTimer = null
        if (alive) void load(state.cwd, false)
      }, 500)
    })
  )
  // 命令面板发来的"打开某目录"请求优先（首次挂载时消费；已挂载走上面的 watch）
  const requested = navStore.consumeSftp(props.tab.serverId)
  if (requested && (await load(requested, true, true, 'manual'))) return
  // 恢复该服务器上次的目录
  const saved = states.get(props.tab.serverId)
  if (saved) {
    state.cwd = saved.cwd
    state.entries = saved.entries
    state.pathHistory = saved.pathHistory
  }
  // 跟随终端：面板不在期间终端目录变过（cd/重连）才跳过去；没变就恢复上次浏览的目录
  let followed = false
  if (!saved || saved.dirVersion !== cwdStore.versionOf(props.tab.serverId)) {
    const tracked = await cwdStore.cwdOf(props.tab.serverId)
    if (!alive) return
    if (tracked) followed = await load(tracked, false, true, 'terminal')
  }
  if (!alive) return
  if (!followed) {
    if (saved) {
      void load(saved.cwd, false, false, 'restored')
    } else {
      // 首次进入 home 目录
      try {
        await load(await cwdStore.homeOf(props.tab.serverId), true, false, 'terminal')
      } catch (e) {
        if (alive) message.error(`连接失败：${String(e)}`)
      }
    }
  }
})

onBeforeUnmount(() => {
  alive = false
  for (const u of unsubs) u()
  unsubs.length = 0
  if (refreshTimer) clearTimeout(refreshTimer)
  // 首次加载没完成就切走：保留原有记录，不把默认状态写进去
  if (loadedOnce) {
    saveState()
  }
})

/** 事件退订集合 */
const unsubs: Array<() => void> = []
/** 传输完成后的目录刷新防抖定时器 */
let refreshTimer: ReturnType<typeof setTimeout> | null = null

/** 返回上级 */
function goUp(): void {
  if (state.cwd === '/') return
  void load(crumbParent())
}

function crumbParent(): string {
  const parts = state.cwd.split('/').filter(Boolean)
  parts.pop()
  return '/' + parts.join('/')
}

/** 双击进入目录 / 编辑文件（下载走右键菜单或工具栏按钮） */
function onRowDblClick(row: FileEntry): void {
  if (row.fileType === 'dir' || row.fileType === 'link') {
    void load(state.cwd === '/' ? `/${row.name}` : `${state.cwd}/${row.name}`)
  } else {
    openEditor(row)
  }
}

/** 在线编辑器状态（双击文件 / 右键"编辑"打开） */
const editor = reactive({ show: false, path: '' })

/** 打开远程文件编辑器（只对普通文件；二进制/超大由读取端拦截报错） */
function openEditor(row: FileEntry): void {
  if (row.fileType !== 'file') return
  editor.path = state.cwd === '/' ? `/${row.name}` : `${state.cwd}/${row.name}`
  editor.show = true
}

/** 下载单个文件到默认下载目录 */
function downloadRow(row: FileEntry): void {
  const remotePath = state.cwd === '/' ? `/${row.name}` : `${state.cwd}/${row.name}`
  void window.api
    .transferCreate({
      serverId: props.tab.serverId,
      direction: 'download',
      localPath: appStore.settings.downloadDir,
      remotePath
    })
    .then(() => message.success(`已加入下载队列：${row.name}`))
    .catch((e) => message.error(String(e)))
}

/** 上传按钮 */
async function uploadPick(): Promise<void> {
  try {
    const paths = await window.api.openFilePicker({ title: '选择上传文件', multiple: true })
    await uploadPaths(paths)
  } catch (e) {
    message.error(`选择文件失败：${String(e)}`)
  }
}

/** 拖拽计数（dragover/dragleave 会在子元素间冒泡，直接置 false 会闪烁） */
let dragDepth = 0

function onDragEnter(): void {
  dragDepth++
  dragOver.value = true
}

function onDragLeave(): void {
  dragDepth = Math.max(0, dragDepth - 1)
  if (dragDepth === 0) dragOver.value = false
}

/** 拖拽上传（文件/目录均可） */
async function onDrop(e: DragEvent): Promise<void> {
  dragDepth = 0
  dragOver.value = false
  const files = e.dataTransfer?.files
  if (!files?.length) return
  const paths = Array.from(files)
    .map((f) => window.api.getFilePath(f))
    .filter(Boolean) as string[]
  await uploadPaths(paths)
}

/** 统一上传入口：同名冲突先确认（覆盖 / 跳过同名） */
async function uploadPaths(paths: string[]): Promise<void> {
  if (!paths.length) return
  // 与当前目录列表比对同名（文件级；目录上传的内部冲突由覆盖语义处理）
  const names = new Set(state.entries.filter((e) => e.fileType !== 'dir').map((e) => e.name))
  const conflicts = paths.filter((p) => names.has(p.replace(/.*[\\/]/, '')))
  let toUpload = paths
  if (conflicts.length) {
    const overwrite = await new Promise<boolean>((resolve) => {
      dialog.warning({
        title: '覆盖确认',
        content: `当前目录已存在 ${conflicts.length} 个同名文件（如 ${conflicts[0].replace(/.*[\\/]/, '')}），覆盖还是跳过？`,
        positiveText: '覆盖',
        negativeText: '跳过同名',
        onPositiveClick: () => resolve(true),
        onNegativeClick: () => resolve(false),
        onClose: () => resolve(false)
      })
    })
    if (!overwrite) toUpload = paths.filter((p) => !conflicts.includes(p))
  }
  if (!toUpload.length) {
    message.info('没有可上传的文件')
    return
  }
  if (!alive) return
  let okCount = 0
  const errors: string[] = []
  for (const p of toUpload) {
    try {
      await window.api.transferCreate({
        serverId: props.tab.serverId,
        direction: 'upload',
        localPath: p,
        remotePath: state.cwd
      })
      okCount++
    } catch (e) {
      errors.push(`${p.replace(/.*[\\/]/, '')}：${String(e)}`)
    }
  }
  if (okCount) message.success(`已加入上传队列（${okCount} 个文件）`)
  if (errors.length) message.error(`有 ${errors.length} 项加入失败：${errors[0]}`)
}

/** 新建文件夹 */
function mkdir(): void {
  const nameRef = { value: '' }
  dialog.info({
    title: '新建文件夹',
    content: () => h(NInput, { placeholder: '文件夹名', onInput: (v: string) => (nameRef.value = v), autofocus: true }),
    positiveText: '创建',
    onPositiveClick: async () => {
      if (!nameRef.value) return
      const p = state.cwd === '/' ? `/${nameRef.value}` : `${state.cwd}/${nameRef.value}`
      try {
        await window.api.sftpMkdir({ serverId: props.tab.serverId, path: p })
        void load(state.cwd, false)
      } catch (e) {
        message.error(String(e))
      }
    }
  })
}

/** 重命名 */
function renameRow(row: FileEntry): void {
  const nameRef = { value: row.name }
  dialog.info({
    title: '重命名',
    content: () => h(NInput, { defaultValue: row.name, onInput: (v: string) => (nameRef.value = v), autofocus: true }),
    positiveText: '确定',
    onPositiveClick: async () => {
      if (!nameRef.value || nameRef.value === row.name) return
      const oldPath = state.cwd === '/' ? `/${row.name}` : `${state.cwd}/${row.name}`
      const newPath = state.cwd === '/' ? `/${nameRef.value}` : `${state.cwd}/${nameRef.value}`
      try {
        await window.api.sftpRename({ serverId: props.tab.serverId, oldPath, newPath })
        void load(state.cwd, false)
      } catch (e) {
        message.error(String(e))
      }
    }
  })
}

/** 删除（支持多选） */
function deleteRows(rows: FileEntry[]): void {
  if (!rows.length) return
  dialog.warning({
    title: '删除',
    content: `确定删除 ${rows.length === 1 ? `「${rows[0].name}」` : `${rows.length} 个项目`}？目录将递归删除。`,
    positiveText: '删除',
    negativeText: '取消',
    onPositiveClick: async () => {
      for (const row of rows) {
        const p = state.cwd === '/' ? `/${row.name}` : `${state.cwd}/${row.name}`
        try {
          await window.api.sftpDelete({ serverId: props.tab.serverId, path: p })
        } catch (e) {
          message.error(`删除 ${row.name} 失败：${String(e)}`)
        }
      }
      void load(state.cwd, false)
    }
  })
}

/** 下载多选（默认下载目录） */
function downloadChecked(): void {
  const rows = filteredEntries.value.filter((e) => checked.value.includes(e.name))
  for (const row of rows) downloadRow(row)
}

/** 「下载到…」：弹目录选择器后下载指定行集合 */
async function downloadRowsTo(rows: FileEntry[]): Promise<void> {
  if (!rows.length) return
  let dir: string
  try {
    dir = await window.api.openDirPicker({ title: '选择下载保存位置' })
  } catch (e) {
    message.error(`选择目录失败：${String(e)}`)
    return
  }
  if (!dir || !alive) return
  let okCount = 0
  const errors: string[] = []
  for (const row of rows) {
    const remotePath = state.cwd === '/' ? `/${row.name}` : `${state.cwd}/${row.name}`
    try {
      await window.api.transferCreate({
        serverId: props.tab.serverId,
        direction: 'download',
        localPath: dir,
        remotePath
      })
      okCount++
    } catch (e) {
      errors.push(`${row.name}：${String(e)}`)
    }
  }
  if (okCount) message.success(`已加入下载队列（${okCount} 个 -> ${dir}）`)
  if (errors.length) message.error(`有 ${errors.length} 项加入失败：${errors[0]}`)
}

/** 行右键菜单（文件行多一项"编辑"） */
const menu = ref({ show: false, x: 0, y: 0, row: null as FileEntry | null })
const menuOptions = computed(() => {
  const opts: Array<{ label: string; key: string }> = []
  if (menu.value.row?.fileType === 'file') {
    opts.push({ label: '编辑', key: 'edit' })
    opts.push({ label: '跟踪日志', key: 'tail' })
  }
  opts.push(
    { label: '下载（默认目录）', key: 'download' },
    { label: '下载到…', key: 'downloadTo' },
    { label: '重命名', key: 'rename' },
    { label: '删除', key: 'delete' },
    { label: '复制路径', key: 'copypath' }
  )
  return opts
})

function onRowMenu(e: MouseEvent, row: FileEntry): void {
  menu.value = { show: true, x: e.clientX, y: e.clientY, row }
}

function onMenuAction(key: string): void {
  const row = menu.value.row
  menu.value.show = false
  if (!row) return
  const p = state.cwd === '/' ? `/${row.name}` : `${state.cwd}/${row.name}`
  switch (key) {
    case 'edit':
      openEditor(row)
      break
    case 'tail': {
      // 打开日志跟踪标签并自动开始跟踪该文件
      navStore.requestLog(props.tab.serverId, p)
      void tabsStore.open(props.tab.serverId, 'logs')
      break
    }
    case 'download':
      downloadRow(row)
      break
    case 'downloadTo': {
      // 勾选集包含当前行时对整个勾选集合生效，否则只下当前行
      const targets = checked.value.includes(row.name)
        ? filteredEntries.value.filter((e) => checked.value.includes(e.name))
        : [row]
      void downloadRowsTo(targets)
      break
    }
    case 'rename':
      renameRow(row)
      break
    case 'delete':
      deleteRows([row])
      break
    case 'copypath':
      void navigator.clipboard.writeText(p)
      message.success('已复制路径')
      break
  }
}
</script>

<template>
  <div
    class="sftp-view"
    @dragenter.prevent="onDragEnter"
    @dragover.prevent="dragOver = true"
    @dragleave.prevent="onDragLeave"
    @drop.prevent="onDrop"
  >
    <!-- 工具栏 -->
    <div class="toolbar">
      <n-button size="tiny" quaternary @click="goUp" title="上级目录">↑</n-button>
      <n-button size="tiny" quaternary @click="load(state.cwd, false)" title="刷新">⟳</n-button>
      <div class="pathbar">
        <div class="path-main" title="点击空白处或铅笔图标可手动输入路径，Enter 跳转" @click="onPathbarClick">
          <template v-if="!pathEditing">
            <span
              v-for="c in crumbs"
              :key="c.path"
              class="crumb"
              :class="{ current: c.path === state.cwd }"
              @click.stop="load(c.path)"
            >{{ c.label }}</span>
          </template>
          <input
            v-else
            ref="pathInputEl"
            v-model="pathDraft"
            class="path-input"
            spellcheck="false"
            @keydown.enter.prevent="submitPath"
            @keydown.esc.prevent="cancelPath"
            @blur="pathEditing = false"
          />
        </div>
        <n-button v-if="!pathEditing" size="tiny" quaternary title="手动输入路径" @click="startEditPath">
          <template #icon>
            <n-icon size="12"><PencilOutline /></n-icon>
          </template>
        </n-button>
        <!-- 目录来源：跟随终端 / 上次浏览 / 自己导航；悬停可见终端报告的目录与来源（诊断跟丢用） -->
        <span
          class="src-tag"
          :class="state.source"
          :title="srcTagTitle"
        >
          {{ state.source === 'terminal' ? '↔ 终端目录' : state.source === 'restored' ? '上次浏览' : '手动' }}
        </span>
      </div>
      <n-button size="tiny" @click="uploadPick">上传</n-button>
      <n-button size="tiny" :disabled="!checked.length" @click="downloadChecked">下载所选</n-button>
      <n-button size="tiny" :disabled="!checked.length" @click="downloadRowsTo(filteredEntries.filter((e) => checked.includes(e.name)))">下载到…</n-button>
      <n-button size="tiny" :disabled="!checked.length" @click="deleteRows(filteredEntries.filter((e) => checked.includes(e.name)))">删除所选</n-button>
      <n-button size="tiny" quaternary @click="mkdir">+ 文件夹</n-button>
      <n-button size="tiny" quaternary @click="toggleHidden" :title="showHidden ? '隐藏点开头文件' : '显示点开头文件'">
        <template #icon>
          <n-icon><component :is="showHidden ? EyeOffOutline : EyeOutline" /></n-icon>
        </template>
      </n-button>
    </div>

    <!-- 文件列表（flex-height 模式下外层不可再包 n-spin，否则高度塌陷） -->
    <div class="table-wrap">
        <n-data-table
          :columns="columns"
          :data="filteredEntries"
        :row-key="(row: FileEntry) => row.name"
        v-model:checked-row-keys="checked"
        :loading="state.loading"
        size="small"
        flex-height
        class="table"
        :row-props="(row: FileEntry) => ({
          onDblclick: () => onRowDblClick(row),
          onContextmenu: (e: MouseEvent) => onRowMenu(e, row)
        })"
      />
    </div>

    <!-- 拖拽提示 -->
    <div v-if="dragOver" class="drop-mask">松开上传到 {{ state.cwd }}</div>

    <!-- 右键菜单 -->
    <n-dropdown
      placement="bottom-start"
      trigger="manual"
      :x="menu.x"
      :y="menu.y"
      :options="menuOptions"
      :show="menu.show"
      :on-clickoutside="() => (menu.show = false)"
      @select="onMenuAction"
      @update:show="(v: boolean) => (menu.show = v)"
    />

    <!-- 远程文件在线编辑器（保存后刷新目录列表的时间/大小） -->
    <RemoteFileEditor
      v-model:show="editor.show"
      :server-id="props.tab.serverId"
      :path="editor.path"
      @saved="load(state.cwd, false)"
    />
  </div>
</template>

<style scoped>
.sftp-view {
  display: flex;
  flex-direction: column;
  height: 100%;
  position: relative;
  background: var(--bg);
}
.toolbar {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 10px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-panel);
}
.pathbar {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 2px;
}
/* 目录来源标签：跟随终端时用主色，其余灰色（一眼看出是否跟随） */
.src-tag {
  flex-shrink: 0;
  margin-left: 6px;
  padding: 1px 7px;
  border-radius: 9px;
  font-size: 10.5px;
  line-height: 16px;
  color: var(--text-faint);
  background: var(--bg-hover);
  white-space: nowrap;
  cursor: default;
}
.src-tag.terminal {
  color: var(--primary-bright);
  background: rgba(24, 160, 88, 0.1);
}
.path-main {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  overflow-x: auto;
  white-space: nowrap;
  font-size: 12px;
  line-height: 1;
  padding: 2px 0;
  cursor: text;
}
/* 每个分段自带前导斜杠，段间不再留白，整体显示为 /a/b/c */
.crumb {
  flex: 0 0 auto;
  padding: 2px 1px;
  border-radius: 3px;
  color: var(--text-dim);
  cursor: pointer;
}
.crumb:hover {
  color: var(--text);
  background: var(--bg-hover);
}
.crumb.current {
  color: var(--text);
}
.path-input {
  flex: 1;
  min-width: 0;
  border: none;
  outline: none;
  background: transparent;
  color: var(--text);
  font-family: inherit;
  font-size: 12px;
  padding: 0;
}
.table-wrap {
  flex: 1;
  min-height: 0;
  overflow: hidden;
  /* 文件列表悬停保持标准箭头（文本区不再显示 I 型光标） */
  cursor: default;
}
.table {
  height: 100%;
  cursor: default;
}
.table :deep(td),
.table :deep(th) {
  cursor: default;
}
.file-icon {
  margin-right: 6px;
}
.file-name {
  display: inline-flex;
  align-items: center;
}
.link-target {
  color: var(--text-faint);
  font-size: 11px;
  margin-left: 6px;
}
.drop-mask {
  position: absolute;
  inset: 0;
  background: rgba(24, 160, 88, 0.12);
  border: 2px dashed var(--primary);
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 15px;
  color: var(--primary);
  z-index: 5;
  pointer-events: none;
}
</style>
