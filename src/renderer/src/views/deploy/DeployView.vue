<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { storeToRefs } from 'pinia'
import {
  NButton,
  NDropdown,
  NInput,
  NInputNumber,
  NModal,
  NSelect,
  NSwitch,
  useDialog,
  useMessage
} from 'naive-ui'
import {
  CloudUploadOutline,
  PulseOutline,
  ServerOutline,
  TerminalOutline,
  ArrowDownOutline,
  ArrowUpOutline,
  CloseOutline
} from '@vicons/ionicons5'
import type { DeployImportResult, DeployProfile, DeployStep, DeployStepType, TabInfo } from '@shared/types'
import { newStepId } from '@shared/deploy-utils'
import { parentDir } from '@shared/path-utils'
import { useAppStore } from '../../stores/app'
import { useDeployStore } from '../../stores/deploy'
import { formatBytes } from '../../utils'

defineProps<{ tab: TabInfo }>()

const appStore = useAppStore()
const deployStore = useDeployStore()
const message = useMessage()
const dialog = useDialog()

// ============ 方案列表与编辑状态（编辑状态存 store，切标签不丢） ============

const profiles = computed(() => appStore.data?.deployProfiles ?? [])
/** 当前选中方案与编辑副本（来自 deploy store，跨标签保活） */
const { selectedId, editing } = storeToRefs(deployStore)

/** 左栏搜索关键词（按方案名 / 主服务器名实时过滤） */
const searchKw = ref('')
const searchFocused = ref(false)
const searching = computed(() => !!searchKw.value.trim())

/** 左栏分区：按部署分组折叠展示，无分组体系时平铺；搜索时只保留有匹配的分组 */
const sections = computed(() => {
  const kw = searchKw.value.trim().toLowerCase()
  const pool = kw
    ? profiles.value.filter(
        (p) => p.name.toLowerCase().includes(kw) || appStore.serverName(p.serverId).toLowerCase().includes(kw)
      )
    : profiles.value
  const groups = [...appStore.deployGroups].sort((a, b) => a.order - b.order)
  if (!groups.length) return [{ id: '', name: '', showHead: false, profiles: pool }]
  const list = groups.map((g) => ({
    id: g.id,
    name: g.name,
    showHead: true,
    profiles: pool.filter((p) => p.groupId === g.id)
  }))
  const rest = pool.filter((p) => !groups.some((g) => g.id === p.groupId))
  if (rest.length) list.push({ id: '', name: '未分组', showHead: true, profiles: rest })
  return kw ? list.filter((s) => s.profiles.length) : list
})

/** 分组下拉选项（编辑器头部） */
const groupOptions = computed(() => [
  { label: '未分组', value: '' },
  ...appStore.deployGroups.map((g) => ({ label: g.name, value: g.id }))
])

/** 拖拽换分组 */
const dragProfileId = ref('')

function onDragStart(p: DeployProfile, e: DragEvent): void {
  dragProfileId.value = p.id
  if (e.dataTransfer) {
    e.dataTransfer.setData('application/x-yst-deploy', p.id)
    e.dataTransfer.effectAllowed = 'move'
  }
}

/** 拖拽中途松手（落在分组外）：清掉拖拽源，之后别的内容拖到分组上不会误移方案 */
function onDragEnd(): void {
  dragProfileId.value = ''
}

async function onDropToGroup(e: DragEvent, groupId: string): Promise<void> {
  // 只接收方案卡片自己的拖放（服务器行/标签页/外部文件不算）
  if (!e.dataTransfer?.types.includes('application/x-yst-deploy')) return
  const id = dragProfileId.value || e.dataTransfer.getData('application/x-yst-deploy')
  dragProfileId.value = ''
  if (!id) return
  const p = profiles.value.find((x) => x.id === id)
  if (!p || p.groupId === groupId) return
  try {
    // IPC 前转普通对象（响应式 Proxy 无法克隆）
    const plain = JSON.parse(JSON.stringify(p)) as DeployProfile
    plain.groupId = groupId
    appStore.data = await window.api.saveDeployProfile(plain)
    if (editing.value?.id === id) editing.value.groupId = groupId
    const name = groupId ? appStore.deployGroups.find((g) => g.id === groupId)?.name ?? groupId : '未分组'
    message.success(`已移至「${name}」`)
  } catch (e) {
    message.error(`移动失败：${e instanceof Error ? e.message : String(e)}`)
  }
}

/** 组折叠状态（默认展开） */
const collapsedGroups = reactive<Record<string, boolean>>({})

function toggleGroup(id: string): void {
  collapsedGroups[id] = !collapsedGroups[id]
}

// ============ 部署分组管理（独立于服务器分组：新建 / 重命名 / 排序 / 删除） ============

/** 新建分组（「＋」菜单 / 空白右键菜单触发，输入行出现在列表末尾） */
const addingGroup = ref(false)
const newGroupName = ref('')

async function confirmAddGroup(): Promise<void> {
  const name = newGroupName.value.trim()
  if (!name) {
    addingGroup.value = false
    return
  }
  const order = Math.max(0, ...appStore.deployGroups.map((g) => g.order)) + 1
  try {
    appStore.data = await window.api.saveDeployGroup({
      id: `dg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name,
      order
    })
    message.success(`已创建分组「${name}」，可把方案拖进来`)
  } catch (e) {
    message.error(`创建分组失败：${e instanceof Error ? e.message : String(e)}`)
    return
  }
  addingGroup.value = false
  newGroupName.value = ''
}

/** 行内重命名（组头「⋯」菜单触发，Enter 或失焦提交）；null 表示没有在重命名 */
const renamingGroupId = ref<string | null>(null)
const renamingName = ref('')

async function commitRenameGroup(): Promise<void> {
  const id = renamingGroupId.value
  const name = renamingName.value.trim()
  renamingGroupId.value = null
  if (!id || !name) return
  const g = appStore.deployGroups.find((x) => x.id === id)
  if (!g || g.name === name) return
  try {
    appStore.data = await window.api.saveDeployGroup({ ...g, name })
  } catch (e) {
    message.error(`重命名失败：${e instanceof Error ? e.message : String(e)}`)
  }
}

/** 行内输入框（重命名分组 / 新建分组）挂载后自动聚焦——vnode 钩子参数是 VNode */
function focusInputEl(vnode: { el: Element | null }): void {
  ;(vnode.el as HTMLInputElement | null)?.focus()
}

/** 组头「⋯」菜单（重命名 / 排序 / 删除） */
const groupMenu = ref({ show: false, x: 0, y: 0, id: '' })
const groupMenuOptions = [
  { key: 'rename', label: '重命名分组' },
  { key: 'up', label: '上移' },
  { key: 'down', label: '下移' },
  { key: 'newGroup', label: '新建分组' },
  { key: 'delete', label: '删除分组', props: { style: 'color: var(--danger)' } }
]

function onGroupMenu(e: MouseEvent, id: string): void {
  groupMenu.value = { show: true, x: e.clientX, y: e.clientY, id }
}

/** 相邻两组换位：交换 order 值 */
async function moveGroup(id: string, dir: -1 | 1): Promise<void> {
  const groups = [...appStore.deployGroups].sort((a, b) => a.order - b.order)
  const idx = groups.findIndex((g) => g.id === id)
  const j = idx + dir
  if (idx < 0 || j < 0 || j >= groups.length) return
  try {
    appStore.data = await window.api.saveDeployGroup({ ...groups[idx], order: groups[j].order })
    appStore.data = await window.api.saveDeployGroup({ ...groups[j], order: groups[idx].order })
  } catch (e) {
    message.error(`移动分组失败：${e instanceof Error ? e.message : String(e)}`)
  }
}

async function onGroupMenuAction(key: string): Promise<void> {
  const id = groupMenu.value.id
  groupMenu.value.show = false
  if (key === 'rename') {
    const g = appStore.deployGroups.find((x) => x.id === id)
    if (!g) return
    renamingGroupId.value = id
    renamingName.value = g.name
  } else if (key === 'up' || key === 'down') {
    await moveGroup(id, key === 'up' ? -1 : 1)
  } else if (key === 'newGroup') {
    addingGroup.value = true
  } else if (key === 'delete') {
    const g = appStore.deployGroups.find((x) => x.id === id)
    if (!g) return
    const count = profiles.value.filter((p) => p.groupId === id).length
    dialog.warning({
      title: '删除部署分组',
      content: `确定删除「${g.name}」？${count ? `组内 ${count} 个方案将移入未分组。` : ''}不影响服务器分组。`,
      positiveText: '删除',
      negativeText: '取消',
      onPositiveClick: async () => {
        appStore.data = await window.api.deleteDeployGroup({ id })
        // 主进程已清空组内方案的 groupId，本地编辑副本同步
        if (editing.value?.groupId === id) editing.value.groupId = ''
      }
    })
  }
}

// ============ 卡片右键菜单（复制 / 删除） ============

const cardMenu = ref({ show: false, x: 0, y: 0, id: '' })

/** 卡片菜单选项（删除用危险色） */
const cardMenuOptions = [
  { key: 'copy', label: '复制方案' },
  { key: 'export', label: '导出方案…' },
  { key: 'delete', label: '删除方案', props: { style: 'color: var(--danger)' } }
]

function onCardMenu(e: MouseEvent, p: DeployProfile): void {
  cardMenu.value = { show: true, x: e.clientX, y: e.clientY, id: p.id }
}

function onCardMenuAction(key: string): void {
  const id = cardMenu.value.id
  cardMenu.value.show = false
  const p = profiles.value.find((x) => x.id === id)
  if (!p) return
  if (key === 'copy') void copyProfile(p)
  else if (key === 'export') void exportProfiles([p], p.name)
  else if (key === 'delete') deleteProfile(p)
}

/** 是否有未保存改动（只比较业务字段） */
function hasUnsavedChanges(): boolean {
  const cur = editing.value
  if (!cur) return false
  const src = profiles.value.find((x) => x.id === cur.id)
  const keyOf = (p: DeployProfile): string =>
    JSON.stringify({ name: p.name, serverId: p.serverId, groupId: p.groupId, steps: p.steps })
  return src ? keyOf(src) !== keyOf(cur) : true
}

function doSelect(id: string): void {
  deployStore.setEditing(id, id ? (profiles.value.find((p) => p.id === id) ?? null) : null)
}

/** 有未保存改动时先确认再执行切换/新建类动作（含再次点击当前卡片、新建、复制） */
function withUnsavedGuard(action: () => void): void {
  if (hasUnsavedChanges()) {
    dialog.warning({
      title: '未保存的改动',
      content: '当前方案有未保存的修改，继续操作将丢失，确定吗？',
      positiveText: '放弃改动',
      negativeText: '留下',
      onPositiveClick: action
    })
    return
  }
  action()
}

/** 选中方案（有未保存改动时先确认；再次点击当前卡片同样确认，避免误触重置编辑副本） */
function selectProfile(id: string): void {
  withUnsavedGuard(() => doSelect(id))
}

/** 首次加载：列表为空时清空选中（新建未保存的草稿不能丢）；否则默认选中第一个 */
watch(
  profiles,
  () => {
    if (!profiles.value.length) {
      deployStore.selectedId = ''
      return
    }
    if (!editing.value) doSelect(profiles.value[0].id)
  },
  { immediate: true }
)

/** 服务器多选选项（按分组组织，供远程命令步骤选目标） */
const serverGroupOptions = computed(() => {
  const groups = appStore.groups
  const item = (id: string) => ({ label: appStore.serverName(id), value: id })
  const options: Array<
    | { type: 'group'; label: string; key: string; children: { label: string; value: string }[] }
    | { label: string; value: string }
  > = []
  for (const g of groups) {
    const children = appStore.servers.filter((s) => s.groupId === g.id).map((s) => item(s.id))
    if (children.length) options.push({ type: 'group', label: g.name, key: g.id, children })
  }
  options.push(...appStore.servers.filter((s) => !groups.some((g) => g.id === s.groupId)).map((s) => item(s.id)))
  return options
})

const serverOptions = computed(() => appStore.servers.map((s) => ({ label: s.name, value: s.id })))

// ============ 步骤编辑 ============

const STEP_TYPE_TEXT: Record<DeployStepType, string> = {
  localCmd: '本地命令',
  upload: '上传',
  remoteCmd: '远程命令',
  probe: '探针'
}

/** 探针常用方式预设（点击整条填入探测命令，再改容器名/端口即可） */
const PROBE_PRESETS: { key: string; label: string; title: string; command: string }[] = [
  {
    key: 'log',
    label: '日志关键词',
    title: '等启动日志出现关键词即视为就绪（如 Spring 的 Started XxxApplication）——把「容器名」和 grep 的关键词改成你的',
    command: `docker logs --since 2m 容器名 2>&1 | grep -m1 'Started'`
  },
  {
    key: 'http',
    label: 'HTTP 健康检查',
    title: '应用提供健康检查接口时用；curl -f 在 4xx/5xx 时返回非 0（未就绪）——把 IP/端口改成你的',
    command: `curl -sf http://127.0.0.1:8080/actuator/health`
  },
  {
    key: 'state',
    label: '容器运行状态',
    title: '只验证容器是否在运行（不校验应用是否就绪）——把「容器名」改成你的',
    command: `docker inspect -f '{{.State.Running}}' 容器名 | grep -q true`
  }
]

/** 步骤缺失的必填项（返回提示文案；已配齐/已禁用返回 null）——卡片黄标与运行前校验共用 */
function stepMissing(step: DeployStep): string | null {
  if (!step.enabled) return null
  if (step.type === 'localCmd' && !step.command?.trim()) return '未填命令'
  if (step.type === 'upload') {
    if (step.uploadMode !== 'pickAtRun' && !(step.localPaths ?? []).length) return '未选文件'
    if (!step.remotePath?.trim()) return '未填远端目录'
  }
  if (step.type === 'remoteCmd' && !step.remoteCommand?.trim()) return '未填命令'
  if (step.type === 'probe' && !step.remoteCommand?.trim()) return '未填探测命令'
  return null
}

/** 当前方案的待配置步骤数（编辑器顶部状态与保存提醒用） */
const missingCount = computed(() => (editing.value?.steps.filter((s) => stepMissing(s)).length ?? 0))

/** 编辑区滚动容器（点击「待配置」定位用） */
const editorEl = ref<HTMLElement | null>(null)

/** 点击「待配置 N 项」：滚动到第一个待配置步骤并高亮一下 */
function locateFirstMissing(): void {
  if (!missingCount.value) return
  const el = editorEl.value?.querySelector('.step-card.missing')
  if (!el) return
  el.scrollIntoView({ behavior: 'smooth', block: 'center' })
  el.classList.remove('flash')
  void (el as HTMLElement).offsetWidth // 重新触发动画
  el.classList.add('flash')
  setTimeout(() => el.classList.remove('flash'), 1600)
}

function addStep(type: DeployStepType): void {
  if (!editing.value) return
  editing.value.steps.push({
    id: newStepId(),
    type,
    name: '',
    enabled: true,
    ...(type === 'localCmd' ? { command: '', cwd: '' } : {}),
    ...(type === 'upload' ? { localPaths: [], remotePath: '/tmp/yst-deploy' } : {}),
    ...(type === 'remoteCmd' ? { remoteCommand: '' } : {}),
    ...(type === 'probe' ? { remoteCommand: PROBE_PRESETS[0].command, probeIntervalSec: 3, probeTimeoutSec: 120 } : {})
  })
}

function removeStep(index: number): void {
  editing.value?.steps.splice(index, 1)
}

function moveStep(index: number, dir: -1 | 1): void {
  const steps = editing.value?.steps
  if (!steps) return
  const j = index + dir
  if (j < 0 || j >= steps.length) return
  ;[steps[index], steps[j]] = [steps[j], steps[index]]
}

/** 部署中心上次选择的目录（全局记忆）：下次打开选择器直达；目录失效由主进程逐级回退 */
const LAST_PICK_DIR_KEY = 'yst-deploy-last-dir'

function lastPickDir(): string | undefined {
  try {
    return localStorage.getItem(LAST_PICK_DIR_KEY) ?? undefined
  } catch {
    return undefined
  }
}

/** 记住选择器落到的目录（选文件存所在目录，选目录存目录本身） */
function rememberDir(dir: string): void {
  if (!dir) return
  try {
    localStorage.setItem(LAST_PICK_DIR_KEY, dir)
  } catch {
    /* localStorage 不可用时静默降级：只是不再记忆位置 */
  }
}

/** 打开系统文件选择器（多选；定位到上次目录并记住本次所在目录）：取消返回空数组 */
async function chooseFiles(title: string): Promise<string[]> {
  const files = await window.api.openFilePicker({ title, multiple: true, defaultPath: lastPickDir() })
  if (files.length) rememberDir(parentDir(files[0]))
  return files
}

/** 打开系统目录选择器（定位到上次目录并记住该目录）：取消返回空串 */
async function chooseDir(title: string): Promise<string> {
  const dir = await window.api.openDirPicker({ title, defaultPath: lastPickDir() })
  if (dir) rememberDir(dir)
  return dir
}

/** 上传步骤：追加本地文件（可多选） */
async function pickFiles(step: DeployStep): Promise<void> {
  const list = (step.localPaths ??= [])
  for (const f of await chooseFiles('选择要上传的文件（可多选）')) if (!list.includes(f)) list.push(f)
}

/** 上传步骤：追加本地目录（递归上传） */
async function pickDir(step: DeployStep): Promise<void> {
  const dir = await chooseDir('选择要上传的目录（递归上传）')
  if (dir && !(step.localPaths ?? []).includes(dir)) (step.localPaths ??= []).push(dir)
}

function removeLocalPath(step: DeployStep, index: number): void {
  step.localPaths?.splice(index, 1)
}

async function pickCwd(step: DeployStep): Promise<void> {
  const dir = await chooseDir('选择本地命令工作目录')
  if (dir) step.cwd = dir
}

/** 芯片只显示文件/目录名（完整路径放悬停提示，避免撑乱布局） */
function shortName(p: string): string {
  const parts = p.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? p
}

/** 远程命令步骤：点击变量芯片插入到命令末尾 */
function insertVar(step: DeployStep, v: string): void {
  step.remoteCommand = (step.remoteCommand ?? '') + v
}

// ============ 保存 / 删除 ============

async function saveProfile(): Promise<boolean> {
  const p = editing.value
  if (!p) return false
  if (!p.name.trim()) {
    message.warning('请填写方案名称')
    return false
  }
  if (!p.serverId) {
    message.warning('请选择主服务器')
    return false
  }
  try {
    // IPC 走 structured clone，Vue 响应式 Proxy 无法被克隆，先序列化成普通对象
    appStore.data = await window.api.saveDeployProfile(JSON.parse(JSON.stringify(p)))
  } catch (e) {
    message.error(`保存失败：${e instanceof Error ? e.message : String(e)}`)
    return false
  }
  const saved = appStore.data.deployProfiles.find((x) => x.id === p.id)
  if (saved) deployStore.setEditing(saved.id, saved)
  message.success('方案已保存')
  return true
}

/** 复制方案（卡片右键）：完整复制含步骤/类型/服务器/分组，改个服务名或文件即可用于下一个应用 */
async function copyProfile(src: DeployProfile): Promise<void> {
  withUnsavedGuard(() => void doCopyProfile(src))
}

async function doCopyProfile(src: DeployProfile): Promise<void> {
  // IPC 前转普通对象（响应式 Proxy 无法克隆）
  const copy = JSON.parse(JSON.stringify(src)) as DeployProfile
  copy.id = `d-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  copy.name = `${src.name} 副本`
  copy.lastRunAt = 0
  copy.lastRunResult = undefined
  try {
    appStore.data = await window.api.saveDeployProfile(copy)
    deployStore.setEditing(copy.id, appStore.data.deployProfiles.find((x) => x.id === copy.id) ?? copy)
    message.success(`已复制为「${copy.name}」，改完记得保存`)
  } catch (e) {
    message.error(`复制失败：${e instanceof Error ? e.message : String(e)}`)
  }
}

function deleteProfile(p: DeployProfile): void {
  dialog.warning({
    title: '删除部署方案',
    content: `确定删除「${p.name}」？此操作不可恢复。`,
    positiveText: '删除',
    negativeText: '取消',
    onPositiveClick: async () => {
      appStore.data = await window.api.deleteDeployProfile({ id: p.id })
      if (selectedId.value === p.id) deployStore.setEditing('', null)
    }
  })
}

// ============ 新建（顶部「＋」下拉 / 列表空白右键共用） ============

/** 顶部「＋」与列表空白右键共用的新建菜单 */
const createMenu = ref({ show: false, x: 0, y: 0 })
const createMenuOptions = [
  { key: 'profile', label: '新建方案' },
  { key: 'group', label: '新建分组' },
  { type: 'divider', key: 'd-io' },
  { key: 'import', label: '导入方案…' },
  { key: 'exportAll', label: '导出全部方案…' }
]

/** 新建菜单（列表空白处右键；卡片 / 组头已 stopPropagation 并接管各自的右键菜单） */
function openCreateMenu(e: MouseEvent): void {
  createMenu.value = { show: true, x: e.clientX, y: e.clientY }
}

/** 菜单由外部点击关闭的时刻（naive-ui 的 clickoutside 在 mouseup 就关菜单、且不 emit update:show） */
let createMenuClosedAt = 0

/** 顶部圆形「＋」：开着的再点一次收起；菜单贴在按钮下方 */
function onCreateBtnClick(e: MouseEvent): void {
  if (Date.now() - createMenuClosedAt < 300) {
    // 这次点击落在"点击外部关闭"之后：视为用户要关闭（mouseup 已关，别再打开）
    createMenu.value = { show: false, x: 0, y: 0 }
    return
  }
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
  createMenu.value = { show: true, x: r.left - 60, y: r.bottom + 6 }
}

/** 点击菜单外部关闭：只在菜单本来开着时记录时刻，供「＋」判断这是"关闭"而不是"打开" */
function onCreateMenuClickoutside(): void {
  if (createMenu.value.show) createMenuClosedAt = Date.now()
  createMenu.value.show = false
}

function onCreateMenuAction(key: string | number): void {
  createMenu.value.show = false
  if (key === 'profile') void createProfile()
  else if (key === 'group') addingGroup.value = true
  else if (key === 'import') void importProfiles()
  else if (key === 'exportAll') void exportAllProfiles()
}

/** 新建：直接创建空方案保存进列表，编辑器里手动添加步骤 */
function createProfile(): void {
  withUnsavedGuard(() => void doCreateProfile())
}

async function doCreateProfile(): Promise<void> {
  if (!appStore.servers.length) {
    message.warning('还没有可用的服务器，请先在左侧新建')
    return
  }
  const draft: DeployProfile = {
    id: `d-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    name: '新方案',
    serverId: appStore.servers[0].id,
    groupId: '',
    steps: [],
    createdAt: 0,
    updatedAt: 0,
    lastRunAt: 0
  }
  deployStore.setEditing(draft.id, draft)
  try {
    // IPC 前转普通对象（响应式 Proxy 无法克隆）
    appStore.data = await window.api.saveDeployProfile(JSON.parse(JSON.stringify(draft)))
    const saved = appStore.data.deployProfiles.find((x) => x.id === draft.id)
    if (saved) deployStore.setEditing(saved.id, saved)
  } catch (e) {
    message.error(`创建失败：${e instanceof Error ? e.message : String(e)}`)
    return
  }
  message.success('已创建，从下方按钮添加步骤')
}

// ============ 导入 / 导出（固化流程跨机器搬运；导出剔除服务器关联，导入后到编辑器里重选主服务器） ============

/** 导出文件过滤器（部署中心导入导出共用） */
const deployFileFilter = [{ name: 'YSTerm 部署方案', extensions: ['json'] }]

/** 导出若干方案到单个文件：保存对话框选位置（取消=无动作），主进程剔除服务器关联后写 JSON */
async function exportProfiles(list: DeployProfile[], defaultName: string): Promise<void> {
  const filePath = await window.api.saveFilePicker({
    title: list.length === 1 ? '导出部署方案' : '导出全部部署方案',
    defaultPath: `${defaultName}.yst-deploy.json`,
    filters: deployFileFilter
  })
  if (!filePath) return
  try {
    await window.api.deployExport({ filePath, profileIds: list.map((p) => p.id) })
    message.success(
      list.length === 1 ? `已导出「${list[0].name}」，可拷到其它机器导入` : `已导出 ${list.length} 个方案`
    )
  } catch (e) {
    message.error(`导出失败：${e instanceof Error ? e.message : String(e)}`)
  }
}

/** 导出全部方案（一个文件打包；还没有方案时提示；默认文件名带日期） */
async function exportAllProfiles(): Promise<void> {
  if (!profiles.value.length) {
    message.warning('还没有可导出的方案')
    return
  }
  const d = new Date()
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`
  await exportProfiles(profiles.value, `部署方案-${stamp}`)
}

/** 导入：多选导出文件 → 落库（只新增不覆盖，同名自动改名；分组按名合并）→ 选中第一个方案去编辑器选主服务器 */
async function importProfiles(): Promise<void> {
  const files = await window.api.openFilePicker({
    title: '选择部署方案导出文件（可多选）',
    multiple: true,
    filters: deployFileFilter,
    defaultPath: lastPickDir()
  })
  if (!files.length) return
  rememberDir(parentDir(files[0]))
  let r: DeployImportResult
  try {
    r = await window.api.deployImport({ files })
  } catch (e) {
    message.error(`导入失败：${e instanceof Error ? e.message : String(e)}`)
    return
  }
  for (const err of r.errors) message.warning(err)
  if (!r.imported.length) {
    if (!r.errors.length) message.warning('所选文件里没有可导入的方案')
    return
  }
  appStore.data = r.data
  const renamed = r.imported.filter((x) => x.renamedFrom)
  message.success(
    `已导入 ${r.imported.length} 个方案，请在编辑器顶部选择主服务器` +
      (renamed.length ? `；${renamed.map((x) => `「${x.renamedFrom}」已改名「${x.name}」`).join('，')}` : '')
  )
  const first = appStore.data.deployProfiles.find((x) => x.id === r.imported[0].id)
  if (first) deployStore.setEditing(first.id, first)
}

// ============ 运行 ============

/** 确认弹窗里展示的执行目标（直连服务器名 + 手填主机名标注"经主服务器"） */
function runTargetNames(p: DeployProfile): string[] {
  const known = new Set(appStore.servers.map((s) => s.id))
  const out = [appStore.serverName(p.serverId)]
  for (const s of p.steps) {
    for (const t of s.serverIds ?? []) out.push(known.has(t) ? appStore.serverName(t) : `${t}（经主服务器）`)
  }
  return [...new Set(out)]
}

/** 当前方案最近一次运行 */
const activeRun = computed(() => (editing.value ? deployStore.latestRunOf(editing.value.id) : null))
/** 展示的是持久化的历史记录（本次会话没跑过，比如刚重启应用） */
const isReplay = computed(() => {
  const run = activeRun.value
  return !!run && !deployStore.runs[run.runId]
})
const runStatusText = computed(() => {
  const run = activeRun.value
  if (!run) return '就绪 · 点击「开始部署」执行方案'
  const prefix = isReplay.value ? '上次' : ''
  if (run.status === 'running') return '部署进行中…'
  if (run.status === 'done') {
    const dur = run.events.find((e) => e.kind === 'runDone')?.durationMs ?? 0
    return `${prefix}部署成功 · ${(dur / 1000).toFixed(1)}s`
  }
  if (run.status === 'failed') return `${prefix}部署失败 · ${run.events.find((e) => e.kind === 'runFail')?.error ?? ''}`
  return `${prefix}已取消`
})

/** 运行前校验：除上传步骤外的启用步骤必填项是否齐全（上传步骤的文件/远端目录在确认弹窗里现选现校验） */
function validateSteps(p: DeployProfile): string | null {
  for (const s of p.steps) {
    if (!s.enabled || s.type === 'upload') continue
    const miss = stepMissing(s)
    if (miss) return `步骤「${s.name || STEP_TYPE_TEXT[s.type]}」${miss}`
  }
  return null
}

/** 运行确认弹窗：上传步骤的本次运行临时配置（确认后随启动请求下发，不写回方案） */
interface RunUploadDraft {
  /** 对应的上传步骤 ID */
  stepId: string
  /** 展示名 */
  name: string
  /** 本次要上传的本地路径 */
  localPaths: string[]
  /** 本次上传的远端目录 */
  remotePath: string
  /** 部署时现选模式：开始前已自动弹选择器选好文件（弹窗内可继续微调） */
  pickAtRun: boolean
}

const runDlg = reactive<{ show: boolean; targetNames: string[]; stepCount: number; uploads: RunUploadDraft[] }>({
  show: false,
  targetNames: [],
  stepCount: 0,
  uploads: []
})
const runStarting = ref(false)

/** 「开始部署」：部署时现选的上传步骤先自动弹文件选择器现选本轮的包，再弹确认面板 */
async function runProfile(): Promise<void> {
  const cur = editing.value
  if (!cur) return
  // 有未保存改动先保存再跑，保证执行的是所见内容
  if (hasUnsavedChanges()) {
    if (!(await saveProfile())) return
  }
  const latest = editing.value
  if (!latest) return
  const invalid = validateSteps(latest)
  if (invalid) {
    message.warning(invalid)
    return
  }
  // 连接由主进程部署时自动建立，无需先打开终端/文件标签
  if (!latest.serverId) {
    message.warning('方案未指定主服务器（导入的方案需先在编辑器顶部选择）')
    return
  }
  if (!appStore.servers.length) {
    message.warning('还没有可用的服务器，请先在左侧新建')
    return
  }
  runDlg.targetNames = runTargetNames(latest)
  runDlg.stepCount = latest.steps.filter((s) => s.enabled).length
  // 启用的上传步骤进弹窗：固定文件模式预填方案配置（可临时调整）；现选模式等选择器结果
  runDlg.uploads = latest.steps
    .filter((s) => s.enabled && s.type === 'upload')
    .map((s) => ({
      stepId: s.id,
      name: s.name || STEP_TYPE_TEXT.upload,
      localPaths: s.uploadMode === 'pickAtRun' ? [] : [...(s.localPaths ?? [])],
      remotePath: s.remotePath ?? '',
      pickAtRun: s.uploadMode === 'pickAtRun'
    }))
  // 现选模式：直接弹文件选择器选本轮要传的文件（定位到上次选包的位置）；取消选择则不开始部署
  for (const u of runDlg.uploads) {
    if (!u.pickAtRun) continue
    const picked = await chooseFiles(`选择「${u.name}」要上传的文件（可多选）`)
    if (!picked.length) {
      message.info('已取消选择文件，本次未部署')
      return
    }
    u.localPaths = picked
  }
  // 有上传步骤且全部固定文件：方案即最终配置，不再弹确认面板直接部署
  // （无上传步骤的纯命令方案维持确认弹窗——那是运行破坏性命令前的最后人工闸）
  if (runDlg.uploads.length > 0 && runDlg.uploads.every((u) => !u.pickAtRun)) {
    await confirmRun()
    return
  }
  runDlg.show = true
}

/** 弹窗确认：校验上传配置后，携临时覆盖启动部署（覆盖仅本次运行生效） */
async function confirmRun(): Promise<void> {
  for (const u of runDlg.uploads) {
    if (!u.localPaths.length) {
      message.warning(`步骤「${u.name}」未选择要上传的文件`)
      return
    }
    if (!u.remotePath.trim()) {
      message.warning(`步骤「${u.name}」未填远端目录`)
      return
    }
  }
  const latest = editing.value
  if (!latest) return
  runStarting.value = true
  try {
    const stepOverrides = runDlg.uploads.map((u) => ({
      stepId: u.stepId,
      localPaths: [...u.localPaths],
      remotePath: u.remotePath
    }))
    await deployStore.start(latest.id, stepOverrides)
    runDlg.show = false
  } catch (e) {
    message.error(e instanceof Error ? e.message : String(e))
  } finally {
    runStarting.value = false
  }
}

/** 弹窗内：为上传步骤临时追加文件 */
async function pickRunFiles(u: RunUploadDraft): Promise<void> {
  for (const f of await chooseFiles('选择要上传的文件（可多选）')) if (!u.localPaths.includes(f)) u.localPaths.push(f)
}

/** 弹窗内：为上传步骤临时追加目录 */
async function pickRunDir(u: RunUploadDraft): Promise<void> {
  const dir = await chooseDir('选择要上传的目录（递归上传）')
  if (dir && !u.localPaths.includes(dir)) u.localPaths.push(dir)
}

/** 弹窗内：移除一条临时上传路径 */
function removeRunPath(u: RunUploadDraft, index: number): void {
  u.localPaths.splice(index, 1)
}

function cancelRun(): void {
  const run = activeRun.value
  if (run && run.status === 'running') deployStore.cancel(run.runId)
}

// ============ 编辑区 / 执行区分隔条（上下拖动调整高度，记到本地） ============

const RUNNER_HEIGHT_KEY = 'yst:deploy-runner-height'
const viewEl = ref<HTMLElement | null>(null)
/** 执行区高度（px） */
const runnerHeight = ref(Number(localStorage.getItem(RUNNER_HEIGHT_KEY)) || 280)
const dragging = ref(false)

/** 当前拖拽分隔条的窗口监听清理函数（组件卸载时兜底移除，防拖拽中途切走标签泄漏） */
let splitterCleanup: (() => void) | null = null

function onSplitterMouseDown(e: MouseEvent): void {
  e.preventDefault()
  const startY = e.clientY
  const startH = runnerHeight.value
  dragging.value = true
  const onMove = (ev: MouseEvent): void => {
    // 向上拖 = 执行区变高；上限给编辑区至少留 160px
    const max = Math.max(160, (viewEl.value?.clientHeight ?? 600) - 160)
    runnerHeight.value = Math.min(max, Math.max(120, startH + (startY - ev.clientY)))
  }
  const onUp = (): void => {
    window.removeEventListener('mousemove', onMove)
    window.removeEventListener('mouseup', onUp)
    splitterCleanup = null
    localStorage.setItem(RUNNER_HEIGHT_KEY, String(runnerHeight.value))
    dragging.value = false
  }
  window.addEventListener('mousemove', onMove)
  window.addEventListener('mouseup', onUp)
  splitterCleanup = onUp
}

onMounted(() => {
  // 窗口比上次小的时候收起过高的执行区，保证编辑区可见
  const max = Math.max(160, (viewEl.value?.clientHeight ?? 600) - 160)
  if (runnerHeight.value > max) runnerHeight.value = max
})

onBeforeUnmount(() => {
  splitterCleanup?.()
})

// ============ 时间线状态（事件流推导） ============

interface StepRuntime {
  status: 'pending' | 'running' | 'done' | 'failed'
  meta: string
  progress?: { transferred: number; total: number }
}

/** 增量维护的步骤状态（只追加处理新事件，避免每个 chunk 全量重算） */
const stepStates = ref<Record<number, StepRuntime>>({})

/** 时间线展示的步骤集：优先用运行开始时的快照（运行中/跑完后编辑步骤不会让状态贴错行） */
const timelineSteps = computed(() => {
  const run = activeRun.value
  const snap = run && 'steps' in run ? run.steps : undefined
  return snap?.length ? snap : (editing.value?.steps ?? [])
})

/**
 * 日志行（命令输出 + 失败/完成摘要）：增量追加新事件，只保留尾部最多 3000 行；
 * 之前每次事件都重算整个事件数组并重建全部日志 VNode，长部署会 O(N²) 卡顿。
 */
const logLines = ref<{ text: string; cls: string }[]>([])
const MAX_LOG_LINES = 3000
let syncedRunKey = ''
let syncedEventCount = 0

function syncRunView(): void {
  const run = activeRun.value
  // 切换方案/新一轮运行/切换实时与回放：重置增量状态
  const key = run ? `${run.runId}:${isReplay.value ? 'replay' : 'live'}` : ''
  if (key !== syncedRunKey) {
    syncedRunKey = key
    syncedEventCount = 0
    stepStates.value = {}
    logLines.value = isReplay.value ? [{ text: '── 上次运行的记录（应用重启前）──', cls: 'dim' }] : []
  }
  if (!run) return
  const events = run.events
  if (syncedEventCount > events.length) syncedEventCount = 0 // 事件数组被裁剪时重放
  if (syncedEventCount === events.length) return
  const map = { ...stepStates.value }
  const lines = logLines.value.slice()
  for (let i = syncedEventCount; i < events.length; i++) {
    const e = events[i]
    if (e.stepIndex !== undefined) {
      const cur = (map[e.stepIndex] ??= { status: 'pending', meta: '' })
      if (e.kind === 'stepStart') {
        cur.status = 'running'
        if (e.host) cur.meta = `@${e.host}`
      } else if (e.kind === 'stepDone') {
        cur.status = 'done'
        cur.meta = `${e.host ? `@${e.host} · ` : ''}${fmtDur(e.durationMs)}`
      } else if (e.kind === 'stepFail') {
        cur.status = 'failed'
        cur.meta = e.error ?? '失败'
      } else if (e.kind === 'uploadProgress') {
        cur.status = 'running'
        cur.progress = { transferred: e.transferredBytes ?? 0, total: e.totalBytes ?? 0 }
      } else if (e.kind === 'probeRetry') {
        cur.status = 'running'
        cur.meta = `${e.host ? `@${e.host} · ` : ''}等待服务就绪 · 第 ${e.attempt} 次未通过（已等 ${fmtDur(e.elapsedMs)}）`
      }
    }
    if (e.kind === 'stepLog' && e.text) {
      const cls = e.stream === 'stderr' ? 'err' : e.text.startsWith('$ ') ? 'dim' : ''
      lines.push({ text: (e.host ? `[${e.host}] ` : '') + e.text.replace(/\n$/, ''), cls })
    } else if (e.kind === 'probeRetry') {
      // 探测未通过不逐条刷屏：连续重试合并为一条等待行，就地更新次数（成功后有 ✓ 行，失败有 stepFail 详情）
      const waitLine = `${e.host ? `[${e.host}] ` : ''}⏳ 部署中，等待服务就绪…（第 ${e.attempt} 次探测未通过，已等待 ${fmtDur(e.elapsedMs)}）`
      const last = lines[lines.length - 1]
      if (last?.cls === 'wait') last.text = waitLine
      else lines.push({ text: waitLine, cls: 'wait' })
    } else if (e.kind === 'stepFail' && e.error) {
      lines.push({ text: `✗ ${e.error}`, cls: 'err' })
    } else if (e.kind === 'runDone') {
      lines.push({ text: `✓ 部署完成，总耗时 ${((e.durationMs ?? 0) / 1000).toFixed(1)}s`, cls: 'ok' })
    } else if (e.kind === 'runCancel') {
      lines.push({ text: '■ 已取消', cls: 'err' })
    }
  }
  syncedEventCount = events.length
  stepStates.value = map
  logLines.value = lines.length > MAX_LOG_LINES ? lines.slice(-MAX_LOG_LINES) : lines
}

watch(
  [() => activeRun.value?.runId, () => activeRun.value?.events.length, isReplay],
  syncRunView,
  { immediate: true, flush: 'post' }
)

const logsEl = ref<HTMLElement | null>(null)
/** 日志自动跟随底部（用户上翻查看历史时暂停，回到底部恢复） */
const autoFollow = ref(true)

function scrollLogBottom(): void {
  void nextTick(() => {
    if (logsEl.value) logsEl.value.scrollTop = logsEl.value.scrollHeight
  })
}

function onLogScroll(): void {
  const el = logsEl.value
  if (!el) return
  autoFollow.value = el.scrollHeight - el.scrollTop - el.clientHeight < 24
}

// 只有新增日志且处于跟随状态时才滚动到底（之前每个 chunk 都强制拉回底部，用户没法上翻看历史输出）
watch(
  () => logLines.value.length,
  () => {
    if (autoFollow.value) scrollLogBottom()
  }
)

function fmtDur(ms?: number): string {
  const s = (ms ?? 0) / 1000
  return s >= 60 ? `${Math.floor(s / 60)}m${Math.round(s % 60)}s` : `${s.toFixed(1)}s`
}

/** 卡片第二行的主服务器文案（导入的方案未指定主服务器时给出占位提示） */
function serverLabel(p: DeployProfile): string {
  return p.serverId ? appStore.serverName(p.serverId) : '未指定服务器'
}

/** 卡片第二行完整文本（悬停提示与展示同源，截断时能看到全文） */
function metaLine(p: DeployProfile): string {
  return `${serverLabel(p)} · ${p.steps.filter((s) => s.enabled).length} 步 · ${fmtLastRun(p)}`
}

/** 左栏卡片的上次部署文案（时间 + 结果；失败/取消同样会记录） */
function fmtLastRun(p: DeployProfile): string {
  if (!p.lastRunAt) return '从未部署'
  const d = new Date(p.lastRunAt)
  const p2 = (x: number): string => String(x).padStart(2, '0')
  const when = `${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`
  if (p.lastRunResult === 'failed') return `上次 ${when} 失败`
  if (p.lastRunResult === 'canceled') return `上次 ${when} 已取消`
  return `✓ 上次部署成功 ${when}`
}
</script>

<template>
  <div ref="viewEl" class="deploy-view" :class="{ dragging }">
    <!-- 左：方案列表（独立部署分组折叠展示 + 搜索过滤 + 右键新建） -->
    <aside class="profiles">
      <div class="profiles-head">
        <span class="title">部署方案</span>
        <button
          class="add-btn"
          :class="{ open: createMenu.show }"
          title="新建方案 / 新建分组"
          @click.stop="onCreateBtnClick"
        >
          ＋
        </button>
      </div>
      <div class="search-wrap">
        <div class="search" :class="{ focus: searchFocused, 'has-text': !!searchKw }">
          <svg
            class="s-ic"
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2.2"
            stroke-linecap="round"
          >
            <circle cx="11" cy="11" r="7" />
            <line x1="21" y1="21" x2="16.2" y2="16.2" />
          </svg>
          <input
            v-model="searchKw"
            placeholder="搜索方案 / 服务器"
            autocomplete="off"
            @focus="searchFocused = true"
            @blur="searchFocused = false"
          />
          <button v-show="searchKw" class="s-clear" title="清空" @click.stop="searchKw = ''">✕</button>
        </div>
      </div>
      <div class="profile-list" @contextmenu.prevent="openCreateMenu">
        <div
          v-for="sec in sections"
          :key="sec.id || '__all__'"
          class="p-group"
          @dragover.prevent
          @drop.prevent="onDropToGroup($event, sec.id)"
        >
          <div
            v-if="sec.showHead"
            class="p-group-head"
            @click="toggleGroup(sec.id)"
            @contextmenu.prevent.stop="sec.id && onGroupMenu($event, sec.id)"
          >
            <span class="arrow" :class="{ collapsed: collapsedGroups[sec.id] && !searching }">▾</span>
            <input
              v-if="renamingGroupId === sec.id"
              v-model="renamingName"
              class="g-rename"
              @click.stop
              @keydown.enter.prevent
              @keyup.enter="commitRenameGroup"
              @blur="commitRenameGroup"
              @vue:mounted="focusInputEl"
            />
            <template v-else>
              <span class="g-name" :title="sec.name">{{ sec.name }}</span>
              <span class="count">{{ sec.profiles.length }}</span>
              <button v-if="sec.id" class="g-op" title="分组操作" @click.stop="onGroupMenu($event, sec.id)">⋯</button>
            </template>
          </div>
          <div v-show="searching || !collapsedGroups[sec.id]">
            <div
              v-for="p in sec.profiles"
              :key="p.id"
              class="profile-card"
              :class="{ active: p.id === selectedId }"
              draggable="true"
              :title="`${p.name}\n${metaLine(p)}\n右键：复制 / 删除`"
              @dragstart="onDragStart(p, $event)"
              @dragend="onDragEnd"
              @click="selectProfile(p.id)"
              @contextmenu.prevent.stop="onCardMenu($event, p)"
            >
              <div class="p-name">
                <span class="p-title" :title="p.name">{{ p.name }}</span>
                <span v-if="deployStore.latestRunOf(p.id)?.status === 'running'" class="running-dot" title="部署中" />
              </div>
              <div class="p-meta" :title="metaLine(p)">
                {{ serverLabel(p) }} · {{ p.steps.filter((s) => s.enabled).length }} 步 ·
                <span class="p-last" :class="p.lastRunResult">{{ fmtLastRun(p) }}</span>
              </div>
            </div>
            <div v-if="sec.showHead && !sec.profiles.length && !searching" class="p-empty">暂无方案，可拖入</div>
          </div>
        </div>
        <!-- 新建分组：行内输入（列表末尾） -->
        <div v-if="addingGroup" class="add-group-inline">
          <input
            v-model="newGroupName"
            placeholder="分组名，如：电商平台"
            @keydown.enter.prevent
            @keyup.enter="confirmAddGroup"
            @vue:mounted="focusInputEl"
          />
          <div class="row">
            <button class="mini-g" @click="addingGroup = false">取消</button>
            <button class="mini-p" @click="confirmAddGroup">创建</button>
          </div>
        </div>
        <div v-if="!profiles.length" class="empty-hint">还没有部署方案<br />点右上「＋」新建</div>
        <div v-else-if="searching && !sections.some((s) => s.profiles.length)" class="empty-hint">
          没有匹配「{{ searchKw }}」的方案
        </div>
      </div>
    </aside>

    <!-- 右：编辑 + 执行 -->
    <main class="main">
      <template v-if="editing">
        <!-- 编辑器 -->
        <section ref="editorEl" class="editor">
          <div class="editor-head">
            <div class="editor-title">
              <n-input v-model:value="editing.name" size="tiny" placeholder="方案名称" class="name-input" />
              <span class="sub">主服务器</span>
              <n-select v-model:value="editing.serverId" :options="serverOptions" size="tiny" filterable class="server-select" />
              <span class="sub">分组</span>
              <n-select v-model:value="editing.groupId" :options="groupOptions" size="tiny" class="group-select" />
            </div>
            <div class="editor-actions">
              <span
                v-if="missingCount"
                class="cfg-state clickable"
                title="还有必填项未填，点击定位到第一个待配置步骤"
                @click="locateFirstMissing"
              >
                待配置 {{ missingCount }} 项
              </span>
              <n-button size="tiny" type="primary" @click="saveProfile">保存方案</n-button>
            </div>
          </div>

          <!-- 空方案：一句提示，添加按钮在下方常驻 -->
          <div v-if="!editing.steps.length" class="empty-steps">还没有任何步骤，从下面选一种开始添加</div>

          <div v-else class="steps">
            <div
              v-for="(step, i) in editing.steps"
              :key="step.id"
              class="step-card"
              :class="{ disabled: !step.enabled, missing: !!stepMissing(step) }"
            >
              <div class="step-order">{{ i + 1 }}</div>
              <div class="step-icon" :class="step.type">
                <n-icon :size="16">
                  <TerminalOutline v-if="step.type === 'localCmd'" />
                  <CloudUploadOutline v-else-if="step.type === 'upload'" />
                  <PulseOutline v-else-if="step.type === 'probe'" />
                  <ServerOutline v-else />
                </n-icon>
              </div>
              <div class="step-body">
                <div class="step-row">
                  <span class="field-label">步骤名称</span>
                  <n-input v-model:value="step.name" size="tiny" :placeholder="STEP_TYPE_TEXT[step.type]" class="step-name" />
                  <span class="step-type-tag">{{ STEP_TYPE_TEXT[step.type] }}</span>
                  <span v-if="stepMissing(step)" class="missing-tag">{{ stepMissing(step) }}</span>
                </div>
                <!-- 本地命令 -->
                <template v-if="step.type === 'localCmd'">
                  <div class="step-row">
                    <span class="field-label">命令</span>
                    <n-input v-model:value="step.command" size="tiny" placeholder="如 npm run build:prod" font="monospace" />
                  </div>
                  <div class="step-row">
                    <span class="field-label">工作目录</span>
                    <n-input v-model:value="step.cwd" size="tiny" placeholder="命令在哪个目录执行（可选）" font="monospace" />
                    <button class="mini-btn" @click="pickCwd(step)">选目录</button>
                  </div>
                </template>
                <!-- 上传 -->
                <template v-else-if="step.type === 'upload'">
                  <!-- 上传模式分段选择：固定文件=每次原样上传；部署时现选=部署弹窗挑本轮的包 -->
                  <div class="seg-row">
                    <div class="mode-seg">
                      <button
                        type="button"
                        class="seg-btn"
                        :class="{ on: step.uploadMode !== 'pickAtRun' }"
                        @click="step.uploadMode = undefined"
                      >固定文件</button>
                      <button
                        type="button"
                        class="seg-btn"
                        :class="{ on: step.uploadMode === 'pickAtRun' }"
                        @click="step.uploadMode = 'pickAtRun'"
                      >部署时现选</button>
                    </div>
                    <span class="seg-hint">{{
                      step.uploadMode === 'pickAtRun' ? '每次部署弹窗选择本轮要传的文件' : '按下面配置的文件列表原样上传'
                    }}</span>
                  </div>
                  <!-- 固定文件模式：空态=虚线拖放区；已选=扁平文件列表 + 文字链接 -->
                  <div v-if="step.uploadMode !== 'pickAtRun'" class="files-block">
                    <div v-if="!(step.localPaths ?? []).length" class="drop-area" @click="pickFiles(step)">
                      <n-icon :size="20" class="drop-ic"><CloudUploadOutline /></n-icon>
                      <span class="drop-text">点击选择文件 · 可按 Ctrl / Shift 多选</span>
                      <button class="drop-link" title="整个目录递归上传" @click.stop="pickDir(step)">＋ 或选择整个目录</button>
                    </div>
                    <template v-else>
                      <div class="file-list">
                        <div v-for="(p, j) in step.localPaths" :key="p" class="file-row">
                          <span class="file-name">{{ shortName(p) }}</span>
                          <span class="file-path" :title="p">{{ p }}</span>
                          <button class="icon-btn del" title="移除" @click="removeLocalPath(step, j)">
                            <n-icon :size="12"><CloseOutline /></n-icon>
                          </button>
                        </div>
                      </div>
                      <div class="files-actions">
                        <button class="link-btn" title="可按住 Ctrl / Shift 一次选多个文件" @click="pickFiles(step)">＋ 添加文件</button>
                        <button class="link-btn" title="整个目录递归上传" @click="pickDir(step)">＋ 添加目录</button>
                      </div>
                    </template>
                  </div>
                  <!-- 现选模式：无需配置，展示说明即可 -->
                  <div v-else class="pick-mode-tip">
                    <n-icon :size="15" class="tip-ic"><CloudUploadOutline /></n-icon>
                    <span>无需配置文件 — 点「开始部署」时弹窗选择本轮的包，自动记住上次的位置</span>
                  </div>
                  <div class="step-row">
                    <span class="field-label">远端目录</span>
                    <n-input v-model:value="step.remotePath" size="tiny" placeholder="上传到服务器的哪个目录，如 /tmp/yst-deploy" font="monospace" />
                  </div>
                  <div class="step-row">
                    <span class="field-label">目标服务器</span>
                    <n-select
                      :value="step.serverIds?.[0] ?? ''"
                      :options="serverOptions"
                      size="tiny"
                      filterable
                      clearable
                      placeholder="不选则用主服务器"
                      class="step-server"
                      @update:value="(v: string | null) => (step.serverIds = v ? [v] : undefined)"
                    />
                  </div>
                </template>
                <!-- 远程命令 -->
                <template v-else-if="step.type === 'remoteCmd'">
                  <div class="step-row">
                    <span class="field-label">命令</span>
                    <n-input
                      v-model:value="step.remoteCommand"
                      type="textarea"
                      :autosize="{ minRows: 2, maxRows: 12 }"
                      size="tiny"
                      placeholder="如 docker cp {remoteFile} web:/app"
                      font="monospace"
                    />
                  </div>
                  <div class="step-row wrap">
                    <span class="field-label">插入变量</span>
                    <button class="var-chip" type="button" title="上传产物在服务器上的完整路径（已含文件名），如 /tmp/yst-deploy/app.jar" @click="insertVar(step, '{remoteFile}')">{remoteFile}</button>
                    <button class="var-chip" type="button" title="仅文件名部分，如 app.jar（按名引用时用，不要与 {remoteFile} 拼接）" @click="insertVar(step, '{fileName}')">{fileName}</button>
                    <button class="var-chip" type="button" title="运行日期 yyyyMMdd" @click="insertVar(step, '{date}')">{date}</button>
                    <button class="var-chip" type="button" title="运行时间 HHmmss" @click="insertVar(step, '{time}')">{time}</button>
                    <span class="var-hint">点击插入到命令末尾 · docker cp 用 {remoteFile} 即可 · 多文件时命令逐个执行</span>
                  </div>
                  <div class="step-row">
                    <span class="field-label">目标服务器</span>
                    <n-select
                      v-model:value="step.serverIds"
                      :options="serverGroupOptions"
                      size="tiny"
                      multiple
                      filterable
                      tag
                      placeholder="选服务器或直接输入主机名回车（经主服务器跳转执行）；不选则用主服务器"
                      class="step-server"
                    />
                  </div>
                </template>
                <!-- 探针 -->
                <template v-else>
                  <div class="step-row">
                    <span class="field-label">探测命令</span>
                    <n-input
                      v-model:value="step.remoteCommand"
                      type="textarea"
                      :autosize="{ minRows: 2, maxRows: 12 }"
                      size="tiny"
                      placeholder="命令成功（退出码 0）= 服务就绪；可用下方「常用方式」一键填入"
                      font="monospace"
                    />
                  </div>
                  <div class="step-row wrap">
                    <span class="field-label">常用方式</span>
                    <button
                      v-for="p in PROBE_PRESETS"
                      :key="p.key"
                      class="var-chip"
                      type="button"
                      :title="p.title"
                      @click="step.remoteCommand = p.command"
                    >
                      {{ p.label }}
                    </button>
                    <span class="var-hint">点击整条替换命令，再把容器名/端口改成你的</span>
                  </div>
                  <div class="step-row wrap">
                    <span class="field-label">插入变量</span>
                    <button class="var-chip" type="button" title="运行日期 yyyyMMdd" @click="insertVar(step, '{date}')">{date}</button>
                    <button class="var-chip" type="button" title="运行时间 HHmmss" @click="insertVar(step, '{time}')">{time}</button>
                    <span class="var-hint">命令退出码 0 即通过；未通过按间隔重试直到超时</span>
                  </div>
                  <div class="step-row">
                    <span class="field-label">目标服务器</span>
                    <n-select
                      v-model:value="step.serverIds"
                      :options="serverGroupOptions"
                      size="tiny"
                      multiple
                      filterable
                      tag
                      placeholder="选服务器或直接输入主机名回车（经主服务器跳转执行）；不选则用主服务器"
                      class="step-server"
                    />
                  </div>
                  <div class="step-row">
                    <span class="field-label">轮询设置</span>
                    <div class="probe-params">
                      <span>间隔</span>
                      <n-input-number
                        :value="step.probeIntervalSec ?? 3"
                        size="tiny"
                        :min="1"
                        :max="3600"
                        style="width: 92px"
                        @update:value="(v: number | null) => (step.probeIntervalSec = v ?? undefined)"
                      />
                      <span>秒 · 超时</span>
                      <n-input-number
                        :value="step.probeTimeoutSec ?? 120"
                        size="tiny"
                        :min="0"
                        :max="86400"
                        style="width: 92px"
                        @update:value="(v: number | null) => (step.probeTimeoutSec = v ?? undefined)"
                      />
                      <span>秒（0 = 一直等）</span>
                    </div>
                  </div>
                </template>
              </div>
              <div class="step-ops">
                <n-switch v-model:value="step.enabled" size="small" />
                <button class="icon-btn" title="上移" @click="moveStep(i, -1)"><n-icon :size="13"><ArrowUpOutline /></n-icon></button>
                <button class="icon-btn" title="下移" @click="moveStep(i, 1)"><n-icon :size="13"><ArrowDownOutline /></n-icon></button>
                <button class="icon-btn del" title="删除" @click="removeStep(i)"><n-icon :size="13"><CloseOutline /></n-icon></button>
              </div>
            </div>
          </div>

          <div class="add-row">
            <button class="add-step" @click="addStep('localCmd')"><n-icon :size="13"><TerminalOutline /></n-icon>本地命令<br /><span class="add-desc">打包 / 压缩等</span></button>
            <button class="add-step" @click="addStep('upload')"><n-icon :size="13"><CloudUploadOutline /></n-icon>上传<br /><span class="add-desc">文件/目录到服务器</span></button>
            <button class="add-step" @click="addStep('remoteCmd')"><n-icon :size="13"><ServerOutline /></n-icon>远程命令<br /><span class="add-desc">在服务器上执行</span></button>
            <button class="add-step" @click="addStep('probe')"><n-icon :size="13"><PulseOutline /></n-icon>探针<br /><span class="add-desc">轮询直到服务就绪</span></button>
          </div>
        </section>

        <!-- 分隔条：上下拖动调整执行区高度 -->
        <div class="splitter" :class="{ on: dragging }" title="拖动调整执行区高度" @mousedown="onSplitterMouseDown" />

        <!-- 执行区 -->
        <section class="runner" :style="{ height: `${runnerHeight}px` }">
          <div class="runner-head">
            <div class="run-state" :class="activeRun?.status">
              <span v-if="activeRun?.status === 'running'" class="pulse-dot" />
              <span v-else-if="activeRun?.status === 'done'" class="state-ic ok">✓</span>
              <span v-else-if="activeRun?.status === 'failed'" class="state-ic bad">✗</span>
              <span v-else-if="activeRun?.status === 'canceled'" class="state-ic">■</span>
              {{ runStatusText }}
            </div>
            <div class="spacer" />
            <button v-if="activeRun?.status === 'running'" class="btn-cancel" @click="cancelRun">■ 取消</button>
            <button v-else class="btn-run" @click="runProfile">▶ 开始部署</button>
          </div>
          <div class="runner-body">
            <div class="timeline">
              <div
                v-for="(step, i) in timelineSteps"
                :key="step.id"
                class="tl-step"
                :class="stepStates[i]?.status ?? (step.enabled ? 'idle' : 'skipped')"
              >
                <div class="tl-dot" />
                <div class="tl-content">
                  <div class="tl-name">
                    <span class="tl-title">{{ step.name || STEP_TYPE_TEXT[step.type] }}</span>
                    <span v-if="step.type === 'probe' && stepStates[i]?.status === 'done'" class="probe-ok-tag">✓ 服务就绪</span>
                    <span v-if="!step.enabled" class="skip-tag">已禁用</span>
                    <span v-if="stepStates[i]?.progress" class="tl-progress-text">
                      {{ formatBytes(stepStates[i]!.progress!.transferred) }} / {{ formatBytes(stepStates[i]!.progress!.total) }}
                    </span>
                  </div>
                  <div class="tl-meta">{{ stepStates[i]?.meta ?? '' }}</div>
                  <div v-if="stepStates[i]?.progress" class="tl-progress">
                    <div
                      class="tl-progress-bar"
                      :style="{ width: `${Math.min(100, (stepStates[i]!.progress!.transferred / Math.max(1, stepStates[i]!.progress!.total)) * 100)}%` }"
                    />
                  </div>
                </div>
              </div>
            </div>
            <div class="logs-wrap">
              <div ref="logsEl" class="logs" @scroll.passive="onLogScroll">
                <div v-if="!logLines.length" class="log-line dim">等待开始部署…（运行时的命令输出与进度会在这里实时展示）</div>
                <div v-for="(l, i) in logLines" :key="i" class="log-line" :class="l.cls">{{ l.text }}</div>
              </div>
              <button v-if="!autoFollow && logLines.length" class="log-jump" @click="scrollLogBottom(); autoFollow = true">
                ↓ 回到底部
              </button>
            </div>
          </div>
        </section>
      </template>

      <div v-else class="empty-view">
        <div class="empty-icon">🚀</div>
        <div>从左侧选择一个部署方案，或点右上「＋」新建</div>
      </div>
    </main>

    <!-- 卡片右键菜单：复制 / 删除 -->
    <n-dropdown
      placement="bottom-start"
      trigger="manual"
      :x="cardMenu.x"
      :y="cardMenu.y"
      :options="cardMenuOptions"
      :show="cardMenu.show"
      :on-clickoutside="() => (cardMenu.show = false)"
      @select="onCardMenuAction"
      @update:show="(v: boolean) => (cardMenu.show = v)"
    />

    <!-- 组头「⋯」菜单：重命名 / 排序 / 删除 -->
    <n-dropdown
      placement="bottom-start"
      trigger="manual"
      :x="groupMenu.x"
      :y="groupMenu.y"
      :options="groupMenuOptions"
      :show="groupMenu.show"
      :on-clickoutside="() => (groupMenu.show = false)"
      @select="onGroupMenuAction"
      @update:show="(v: boolean) => (groupMenu.show = v)"
    />

    <!-- 新建菜单：顶部「＋」/ 列表空白右键共用 -->
    <n-dropdown
      placement="bottom-start"
      trigger="manual"
      :x="createMenu.x"
      :y="createMenu.y"
      :options="createMenuOptions"
      :show="createMenu.show"
      :on-clickoutside="onCreateMenuClickoutside"
      @select="onCreateMenuAction"
      @update:show="(v: boolean) => (createMenu.show = v)"
    />

    <!-- 部署确认弹窗：当场选上传文件/改远端目录（仅本次运行生效，不写回方案） -->
    <n-modal
      v-model:show="runDlg.show"
      preset="card"
      :title="`开始部署 · ${editing?.name ?? ''}`"
      style="width: 560px"
      :mask-closable="false"
    >
      <div class="run-summary">
        <span class="rs-item"><n-icon :size="13"><ServerOutline /></n-icon>{{ runDlg.targetNames.join('、') || '—' }}</span>
        <span class="rs-sep" />
        <span class="rs-item">{{ runDlg.stepCount }} 个步骤</span>
        <span class="rs-sep" />
        <span class="rs-item dim" v-if="runDlg.uploads.length">上传步骤 {{ runDlg.uploads.length }} 个</span>
      </div>
      <div v-for="u in runDlg.uploads" :key="u.stepId" class="dlg-upload">
        <div class="dlg-upload-head">
          <n-icon :size="14" class="dlg-upload-ic"><CloudUploadOutline /></n-icon>
          <span class="dlg-upload-name">{{ u.name }}</span>
          <span v-if="u.pickAtRun" class="dlg-upload-mode">现选本轮的包</span>
        </div>
        <div v-if="!u.localPaths.length" class="drop-area small" @click="pickRunFiles(u)">
          <n-icon :size="18" class="drop-ic"><CloudUploadOutline /></n-icon>
          <span class="drop-text">点击选择文件 · 可多选</span>
        </div>
        <template v-else>
          <div class="file-list">
            <div v-for="(p, j) in u.localPaths" :key="p" class="file-row">
              <span class="file-name">{{ shortName(p) }}</span>
              <span class="file-path" :title="p">{{ p }}</span>
              <button class="icon-btn del" title="移除" @click="removeRunPath(u, j)">
                <n-icon :size="12"><CloseOutline /></n-icon>
              </button>
            </div>
          </div>
          <div class="files-actions">
            <button class="link-btn" title="可按住 Ctrl / Shift 一次选多个文件" @click="pickRunFiles(u)">＋ 添加文件</button>
            <button class="link-btn" title="整个目录递归上传" @click="pickRunDir(u)">＋ 添加目录</button>
          </div>
        </template>
        <div class="dlg-remote">
          <span class="dlg-remote-label">远端目录</span>
          <n-input v-model:value="u.remotePath" size="tiny" placeholder="上传到服务器的哪个目录" font="monospace" />
        </div>
      </div>
      <div class="dlg-note">本次选择仅这一轮部署有效，不会修改方案配置</div>
      <template #footer>
        <div class="run-dlg-footer">
          <n-button size="small" @click="runDlg.show = false">取消</n-button>
          <n-button size="small" type="primary" :loading="runStarting" @click="confirmRun">确认部署</n-button>
        </div>
      </template>
    </n-modal>
  </div>
</template>

<style scoped>
.deploy-view {
  display: flex;
  height: 100%;
  background: var(--bg);
  min-height: 0;
}

/* ============ 左栏：方案列表 ============ */
.profiles {
  width: 248px;
  flex-shrink: 0;
  border-right: 1px solid var(--border);
  background: var(--bg-panel);
  display: flex;
  flex-direction: column;
}
.profiles-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 14px 14px 10px;
}
.profiles-head .title {
  font-size: 12px;
  color: var(--text-faint);
  letter-spacing: 1.5px;
  font-weight: 600;
}
/* 顶部圆形「＋」：新建方案 / 新建分组 */
.add-btn {
  width: 24px;
  height: 24px;
  border-radius: 50%;
  border: 1px solid var(--border);
  background: var(--bg-panel);
  color: var(--text-dim);
  cursor: pointer;
  font-size: 15px;
  line-height: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: all 0.15s;
}
.add-btn:hover {
  border-color: var(--primary);
  color: var(--primary-bright);
  background: rgba(24, 160, 88, 0.06);
}
.add-btn.open {
  border-color: var(--primary);
  color: var(--primary-bright);
  transform: rotate(45deg);
}

/* 搜索框：浅底圆角，聚焦时白底绿光 */
.search-wrap {
  padding: 0 12px 10px;
}
.search {
  position: relative;
  display: flex;
  align-items: center;
  height: 32px;
  border-radius: 8px;
  background: var(--bg);
  border: 1px solid transparent;
  transition: all 0.18s ease;
}
.search:hover {
  background: var(--bg-hover);
}
.search.focus {
  background: var(--bg-panel);
  border-color: var(--primary);
  box-shadow: 0 0 0 3px rgba(24, 160, 88, 0.1);
}
.s-ic {
  flex-shrink: 0;
  margin-left: 10px;
  color: var(--text-faint);
}
.search input {
  flex: 1;
  min-width: 0;
  border: none;
  background: transparent;
  outline: none;
  font-size: 12.5px;
  color: var(--text);
  padding: 0 8px;
  height: 100%;
  font-family: inherit;
}
.search input::placeholder {
  color: var(--text-faint);
}
.s-clear {
  flex-shrink: 0;
  margin-right: 6px;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  border: none;
  background: var(--bg-active);
  color: var(--text-dim);
  cursor: pointer;
  font-size: 10px;
  display: flex;
  align-items: center;
  justify-content: center;
  line-height: 1;
}
.s-clear:hover {
  background: var(--border);
  color: var(--text);
}

.profile-list {
  flex: 1;
  overflow-y: auto;
  padding: 2px 8px 12px;
}
.p-group {
  min-height: 8px; /* 空分组也要能作为拖放目标 */
}
.p-group-head {
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 7px 6px 5px;
  border-radius: 6px;
  font-size: 11.5px;
  color: var(--text-faint);
  font-weight: 600;
  letter-spacing: 0.3px;
  cursor: pointer;
  user-select: none;
  transition: background 0.12s;
}
.p-group-head:hover {
  background: var(--bg-hover);
  color: var(--text-dim);
}
.arrow {
  display: inline-block;
  transition: transform 0.15s;
  font-size: 9px;
  color: var(--text-faint);
}
.arrow.collapsed {
  transform: rotate(-90deg);
}
.g-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.count {
  font-size: 10.5px;
  font-weight: 400;
  color: var(--text-faint);
}
.g-op {
  margin-left: auto;
  border: none;
  background: none;
  color: var(--text-faint);
  cursor: pointer;
  border-radius: 4px;
  width: 20px;
  height: 18px;
  font-size: 13px;
  line-height: 1;
  display: none;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}
.p-group-head:hover .g-op {
  display: flex;
}
.g-op:hover {
  background: var(--bg-active);
  color: var(--text);
}
/* 行内重命名分组 */
.g-rename {
  font-size: 11.5px;
  border: 1px solid var(--primary);
  border-radius: 4px;
  padding: 1px 5px;
  width: 120px;
  outline: none;
  font-family: inherit;
  font-weight: 600;
}
.p-empty {
  padding: 5px 10px;
  font-size: 11px;
  color: var(--text-faint);
}
.profile-card {
  padding: 8px 10px;
  border-radius: 7px;
  cursor: pointer;
  border: 1px solid transparent;
  transition: background 0.13s, border-color 0.13s, box-shadow 0.13s;
  margin-bottom: 1px;
}
.profile-card:hover {
  background: var(--bg-hover);
}
.profile-card.active {
  background: var(--bg-panel);
  border-color: var(--primary);
  box-shadow: 0 1px 6px rgba(24, 160, 88, 0.14), inset 2px 0 0 var(--primary-bright);
}
.p-name {
  font-size: 13px;
  font-weight: 600;
  display: flex;
  align-items: center;
  gap: 6px;
}
.p-title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.p-meta {
  font-size: 11px;
  color: var(--text-faint);
  margin-top: 3px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.p-last {
  font-size: 11px;
  color: var(--text-faint);
}
.p-last.done {
  color: var(--primary-bright);
}
.p-last.failed {
  color: var(--danger);
}
.p-last.canceled {
  color: var(--warn);
}
.running-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--primary-bright);
  animation: pulse 1.6s ease-in-out infinite;
  flex-shrink: 0;
}
.empty-hint {
  margin: 22px 14px;
  font-size: 12px;
  color: var(--text-faint);
  text-align: center;
  line-height: 1.9;
}
/* 新建分组：列表末尾行内输入 */
.add-group-inline {
  padding: 6px 2px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.add-group-inline input {
  height: 28px;
  border: 1px solid var(--primary);
  border-radius: 6px;
  padding: 0 8px;
  font-size: 12px;
  outline: none;
  font-family: inherit;
  background: var(--bg-panel);
  color: var(--text);
  box-shadow: 0 0 0 3px rgba(24, 160, 88, 0.1);
}
.add-group-inline .row {
  display: flex;
  gap: 6px;
  justify-content: flex-end;
}
.mini-p {
  border: none;
  border-radius: 5px;
  padding: 3px 12px;
  font-size: 11.5px;
  cursor: pointer;
  background: var(--primary);
  color: #fff;
  font-weight: 600;
}
.mini-p:hover {
  background: var(--primary-bright);
}
.mini-g {
  border: 1px solid var(--border);
  border-radius: 5px;
  padding: 3px 12px;
  font-size: 11.5px;
  cursor: pointer;
  background: var(--bg-panel);
  color: var(--text-dim);
}
.mini-g:hover {
  background: var(--bg-hover);
}

/* ============ 右侧 ============ */
.main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}

/* 编辑器 */
.editor {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 14px 18px 10px;
}
.editor-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 12px;
  gap: 10px;
}
.editor-title {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.name-input {
  width: 220px;
}
.editor-title .sub {
  font-size: 12px;
  color: var(--text-faint);
  margin-left: 8px;
  white-space: nowrap;
}
.server-select {
  width: 180px;
}
.group-select {
  width: 130px;
}
.cfg-state {
  font-size: 11px;
  color: var(--warn);
  white-space: nowrap;
  align-self: center;
}
.cfg-state.clickable {
  cursor: pointer;
}
.cfg-state.clickable:hover {
  filter: brightness(1.3);
  text-decoration: underline dotted;
}
.step-card.flash {
  animation: stepFlash 1.6s ease;
}
@keyframes stepFlash {
  0%,
  55% {
    box-shadow: 0 0 0 2px var(--warn);
  }
  100% {
    box-shadow: 0 0 0 0 transparent;
  }
}
.editor-actions {
  display: flex;
  gap: 8px;
  flex-shrink: 0;
}

.steps {
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-width: 880px;
}
.step-card {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  padding: 10px 14px;
  background: var(--bg-panel);
  border: 1px solid var(--border);
  border-radius: 8px;
  transition: border-color 0.15s;
}
.step-card:hover {
  border-color: var(--text-faint);
}
.step-card.disabled {
  opacity: 0.45;
}
.step-card.missing {
  border-color: var(--warn);
  box-shadow: inset 2px 0 0 var(--warn);
}
.missing-tag {
  font-size: 10px;
  padding: 1px 6px;
  border-radius: 3px;
  background: rgba(230, 162, 60, 0.15);
  color: var(--warn);
  white-space: nowrap;
  flex-shrink: 0;
}
.step-order {
  font-size: 11px;
  color: var(--text-faint);
  width: 14px;
  text-align: center;
  padding-top: 6px;
}
.step-icon {
  width: 30px;
  height: 30px;
  border-radius: 8px;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  margin-top: 1px;
}
.step-icon.localCmd {
  background: rgba(230, 162, 60, 0.13);
  color: var(--warn);
}
.step-icon.upload {
  background: rgba(45, 212, 167, 0.12);
  color: var(--primary-bright);
}
.step-icon.remoteCmd {
  background: rgba(96, 165, 250, 0.13);
  color: #60a5fa;
}
.step-icon.probe {
  background: rgba(192, 132, 252, 0.13);
  color: #c084fc;
}
.probe-params {
  flex: 1;
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--text-faint);
  font-size: 12px;
  min-width: 0;
}
.step-body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.step-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.step-row.wrap {
  flex-wrap: wrap;
}
.field-label {
  width: 62px;
  flex-shrink: 0;
  font-size: 11.5px;
  color: var(--text-faint);
  text-align: right;
  white-space: nowrap;
}
.step-name {
  max-width: 220px;
}
.step-type-tag {
  font-size: 10px;
  padding: 1px 6px;
  border-radius: 3px;
  font-weight: 500;
  background: var(--bg-active);
  color: var(--text-dim);
  white-space: nowrap;
}
/* —— 上传模式分段选择 —— */
.seg-row {
  display: flex;
  align-items: center;
  gap: 10px;
}
.mode-seg {
  display: inline-flex;
  border: 1px solid var(--border);
  border-radius: 7px;
  overflow: hidden;
  flex-shrink: 0;
}
.seg-btn {
  border: none;
  background: transparent;
  padding: 4px 14px;
  font-size: 11.5px;
  color: var(--text-dim);
  cursor: pointer;
  transition: all 0.15s;
}
.seg-btn + .seg-btn {
  border-left: 1px solid var(--border);
}
.seg-btn:hover {
  color: var(--text);
}
.seg-btn.on {
  background: var(--primary);
  color: #fff;
  font-weight: 600;
}
.seg-hint {
  font-size: 11px;
  color: var(--text-faint);
}
/* —— 固定文件模式 —— */
.files-block {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
/* 空态：虚线拖放区（已选文件后不再出现，避免嵌套框） */
.drop-area {
  border: 1.5px dashed var(--border);
  border-radius: 8px;
  padding: 14px 10px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  cursor: pointer;
  transition: all 0.15s;
  background: transparent;
}
.drop-area:hover {
  border-color: var(--primary-bright);
  background: rgba(24, 160, 88, 0.04);
}
.drop-area.small {
  padding: 12px 8px;
}
.drop-ic {
  color: var(--text-faint);
  transition: color 0.15s;
}
.drop-area:hover .drop-ic {
  color: var(--primary-bright);
}
.drop-text {
  font-size: 11.5px;
  color: var(--text-dim);
}
/* 拖放区内的小链接（选目录入口，不打断整块点击选文件） */
.drop-link {
  border: none;
  background: none;
  padding: 2px 4px;
  margin-top: 4px;
  font-size: 11px;
  color: var(--primary-bright);
  cursor: pointer;
  border-radius: 4px;
}
.drop-link:hover {
  background: rgba(24, 160, 88, 0.08);
}
/* 已选文件后的操作链接 */
.link-btn {
  border: none;
  background: none;
  padding: 2px 6px;
  font-size: 11px;
  color: var(--primary-bright);
  cursor: pointer;
  border-radius: 4px;
}
.link-btn:hover {
  background: rgba(24, 160, 88, 0.08);
}
.pick-mode-tip {
  display: flex;
  align-items: center;
  gap: 8px;
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 8px 10px;
  font-size: 11.5px;
  color: var(--text-dim);
  background: var(--bg-hover);
}
.tip-ic {
  color: var(--primary-bright);
  flex-shrink: 0;
}
/* —— 确认弹窗 —— */
.run-summary {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 12px;
  color: var(--text-dim);
  margin-bottom: 12px;
  padding: 8px 12px;
  background: var(--bg-hover);
  border-radius: 8px;
}
.rs-item {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  white-space: nowrap;
}
.rs-item.dim {
  color: var(--text-faint);
}
.rs-sep {
  width: 1px;
  height: 12px;
  background: var(--border);
}
.dlg-upload {
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 10px 12px;
  margin-bottom: 10px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.dlg-upload-head {
  display: flex;
  align-items: center;
  gap: 6px;
}
.dlg-upload-ic {
  color: var(--primary-bright);
}
.dlg-upload-name {
  font-size: 12px;
  font-weight: 600;
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dlg-upload-mode {
  font-size: 10px;
  padding: 1px 7px;
  border-radius: 999px;
  background: rgba(24, 160, 88, 0.1);
  color: var(--primary-bright);
  white-space: nowrap;
}
.dlg-remote {
  display: flex;
  align-items: center;
  gap: 8px;
}
.dlg-remote-label {
  font-size: 11.5px;
  color: var(--text-faint);
  flex-shrink: 0;
}
.files-actions {
  display: flex;
  gap: 6px;
}
.dlg-note {
  font-size: 11.5px;
  color: var(--text-faint);
  margin-top: 2px;
}
.run-dlg-footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
.file-list {
  display: flex;
  flex-direction: column;
  border: 1px solid var(--border);
  border-radius: 6px;
  overflow: hidden;
}
.file-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 6px 4px 10px;
  min-width: 0;
}
.file-row + .file-row {
  border-top: 1px solid var(--bg-hover);
}
.file-row:hover {
  background: var(--bg-hover);
}
.file-name {
  font-size: 12px;
  font-family: Consolas, 'Cascadia Mono', monospace;
  white-space: nowrap;
  flex-shrink: 0;
  max-width: 220px;
  overflow: hidden;
  text-overflow: ellipsis;
}
.file-path {
  flex: 1;
  min-width: 0;
  font-size: 10.5px;
  color: var(--text-faint);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.file-row .icon-btn {
  width: 18px;
  height: 18px;
  border: none;
}
.var-chip {
  border: 1px solid var(--border);
  background: var(--bg-active);
  color: var(--primary-bright);
  border-radius: 4px;
  padding: 1px 7px;
  font-size: 11px;
  font-family: Consolas, 'Cascadia Mono', monospace;
  cursor: pointer;
  transition: all 0.15s;
  white-space: nowrap;
}
.var-chip:hover {
  border-color: var(--primary);
  background: var(--bg-hover);
}
.var-hint {
  font-size: 10.5px;
  color: var(--text-faint);
  line-height: 1.5;
}
.step-server {
  flex: 1;
  min-width: 220px;
  max-width: 360px;
}
.step-ops {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
  padding-top: 3px;
}
.icon-btn {
  width: 22px;
  height: 22px;
  border-radius: 4px;
  border: 1px solid var(--border);
  background: transparent;
  color: var(--text-faint);
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: all 0.15s;
}
.icon-btn:hover {
  color: var(--text);
  background: var(--bg-hover);
}
.icon-btn.del:hover {
  color: var(--danger);
  border-color: var(--danger);
}
.add-row {
  display: flex;
  gap: 8px;
}
.add-step {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 2px;
  border: 1px dashed var(--border);
  background: transparent;
  color: var(--text-dim);
  border-radius: 8px;
  padding: 8px;
  font-size: 12px;
  cursor: pointer;
  transition: all 0.15s;
}
.add-step:hover {
  color: var(--primary-bright);
  border-color: var(--primary);
}
.add-desc {
  font-size: 10.5px;
  color: var(--text-faint);
}

/* ============ 编辑区 / 执行区 ============ */
/* 分隔条：中间一段短横作为抓手 */
.splitter {
  height: 6px;
  flex-shrink: 0;
  cursor: row-resize;
  background: var(--bg-panel);
  border-top: 1px solid var(--border);
  position: relative;
  z-index: 2;
}
.splitter::after {
  content: '';
  position: absolute;
  left: 50%;
  top: 2px;
  width: 40px;
  height: 2px;
  margin-left: -20px;
  border-radius: 1px;
  background: var(--text-faint);
  opacity: 0.6;
}
.splitter:hover::after,
.splitter.on::after {
  background: var(--primary-bright);
  opacity: 1;
}
.deploy-view.dragging,
.deploy-view.dragging * {
  cursor: row-resize;
  user-select: none;
}
.runner {
  flex-shrink: 0;
  background: var(--bg-panel);
  display: flex;
  flex-direction: column;
}
.runner-head {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 18px;
  border-bottom: 1px solid var(--border);
}
.run-state {
  font-size: 12px;
  color: var(--text-dim);
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.run-state.done,
.run-state.failed,
.run-state.canceled {
  border-radius: 999px;
  padding: 3px 12px;
}
.run-state.done {
  color: var(--primary-bright);
  background: rgba(24, 160, 88, 0.12);
  border: 1px solid rgba(24, 160, 88, 0.4);
}
.run-state.failed {
  color: var(--danger);
  background: rgba(208, 48, 80, 0.12);
  border: 1px solid rgba(208, 48, 80, 0.4);
}
.run-state.canceled {
  color: var(--warn);
  background: rgba(240, 160, 32, 0.1);
  border: 1px solid rgba(240, 160, 32, 0.35);
}
.state-ic {
  font-weight: 700;
  flex-shrink: 0;
}
.state-ic.ok {
  color: var(--primary-bright);
}
.state-ic.bad {
  color: var(--danger);
}
.probe-ok-tag {
  font-size: 10px;
  padding: 0 5px;
  border-radius: 3px;
  color: var(--primary-bright);
  background: rgba(24, 160, 88, 0.14);
  border: 1px solid rgba(24, 160, 88, 0.4);
}
.pulse-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--primary-bright);
  animation: pulse 1.6s ease-in-out infinite;
  flex-shrink: 0;
}
@keyframes pulse {
  0%,
  100% {
    box-shadow: 0 0 0 0 rgba(45, 212, 167, 0.4);
  }
  50% {
    box-shadow: 0 0 0 6px rgba(45, 212, 167, 0);
  }
}
.spacer {
  flex: 1;
}
.btn-run {
  border: none;
  border-radius: 5px;
  padding: 6px 18px;
  font-size: 12.5px;
  font-weight: 600;
  color: #fff;
  cursor: pointer;
  background: linear-gradient(90deg, #14b8a6, #2dd4a7, #18a058, #14b8a6);
  background-size: 200% 100%;
  animation: flow 6s linear infinite;
  transition: filter 0.15s;
  white-space: nowrap;
}
.btn-run:hover {
  filter: brightness(1.12);
  box-shadow: 0 0 14px rgba(45, 212, 167, 0.35);
}
@keyframes flow {
  to {
    background-position: 200% 0;
  }
}
.btn-cancel {
  border: 1px solid var(--danger);
  background: transparent;
  color: var(--danger);
  border-radius: 5px;
  padding: 5px 14px;
  font-size: 12px;
  cursor: pointer;
  white-space: nowrap;
}
.btn-cancel:hover {
  background: rgba(229, 72, 77, 0.1);
}
.runner-body {
  flex: 1;
  display: flex;
  min-height: 0;
}

/* 时间线 */
.timeline {
  width: 320px;
  flex-shrink: 0;
  padding: 14px 6px 10px 18px;
  overflow-y: auto;
}
.tl-step {
  display: flex;
  gap: 12px;
  position: relative;
  padding-bottom: 14px;
}
.tl-step:last-child {
  padding-bottom: 0;
}
.tl-step::before {
  content: '';
  position: absolute;
  left: 9px;
  top: 20px;
  bottom: -2px;
  width: 2px;
  background: var(--border);
}
.tl-step:last-child::before {
  display: none;
}
.tl-step.done::before {
  background: var(--primary);
}
.tl-step.running::before {
  background: linear-gradient(180deg, #14b8a6, #2dd4a7, #18a058, #14b8a6);
  background-size: 100% 200%;
  animation: vflow 1.2s linear infinite;
}
@keyframes vflow {
  to {
    background-position: 0 -200%;
  }
}
.tl-dot {
  width: 20px;
  height: 20px;
  border-radius: 50%;
  flex-shrink: 0;
  z-index: 1;
  border: 2px solid var(--border);
  background: var(--bg-panel);
}
.tl-step.done .tl-dot {
  border-color: var(--primary);
  background: var(--primary);
}
.tl-step.running .tl-dot {
  border-color: var(--primary-bright);
  animation: pulse 1.6s ease-in-out infinite;
}
.tl-step.failed .tl-dot {
  border-color: var(--danger);
  background: var(--danger);
}
.tl-step.skipped {
  opacity: 0.45;
}
.tl-content {
  flex: 1;
  min-width: 0;
  padding-top: 2px;
}
.tl-name {
  font-size: 12.5px;
  color: var(--text-faint);
  display: flex;
  align-items: center;
  gap: 6px;
}
.tl-step.done .tl-name,
.tl-step.running .tl-name,
.tl-step.failed .tl-name {
  color: var(--text);
}
.skip-tag {
  font-size: 10px;
  padding: 0 5px;
  border-radius: 3px;
  background: var(--bg-active);
  color: var(--text-faint);
}
.tl-step.running .tl-title {
  position: relative;
}
.tl-step.running .tl-title::after {
  content: '';
  position: absolute;
  left: 0;
  right: 0;
  bottom: -3px;
  height: 1.5px;
  background: linear-gradient(90deg, #14b8a6, #2dd4a7, #18a058, #14b8a6);
  background-size: 200% 100%;
  animation: flow 2.4s linear infinite;
  border-radius: 2px;
}
.tl-meta {
  font-size: 11px;
  margin-top: 3px;
  color: var(--text-faint);
  word-break: break-all;
}
.tl-step.failed .tl-meta {
  color: var(--danger);
}
.tl-progress {
  margin-top: 6px;
  height: 4px;
  border-radius: 2px;
  background: var(--bg-active);
  overflow: hidden;
}
.tl-progress-bar {
  height: 100%;
  border-radius: 2px;
  background: linear-gradient(90deg, #14b8a6, #2dd4a7, #18a058, #14b8a6);
  background-size: 200% 100%;
  animation: flow 2s linear infinite;
  transition: width 0.3s;
}
.tl-progress-text {
  font-size: 10.5px;
  color: var(--text-faint);
  margin-left: auto;
  white-space: nowrap;
}

/* 日志 */
.logs-wrap {
  flex: 1;
  min-width: 0;
  position: relative;
  display: flex;
}
.logs {
  flex: 1;
  min-width: 0;
  margin: 10px 14px 10px 0;
  border-radius: 8px;
  background: var(--bg);
  border: 1px solid var(--border);
  overflow-y: auto;
  padding: 10px 12px;
  font-family: Consolas, 'Cascadia Mono', monospace;
  font-size: 11.5px;
  line-height: 1.7;
}
.log-jump {
  position: absolute;
  right: 26px;
  bottom: 20px;
  padding: 3px 10px;
  font-size: 11px;
  color: var(--text);
  background: var(--bg-panel);
  border: 1px solid var(--border);
  border-radius: 12px;
  cursor: pointer;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.25);
}
.log-jump:hover {
  border-color: var(--primary);
  color: var(--primary);
}
.log-line {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.log-line.ok {
  color: var(--primary-bright);
}
.log-line.err {
  color: var(--danger);
}
.log-line.dim {
  color: var(--text-faint);
}
.log-line.wait {
  color: var(--warn);
}

/* 空视图 */
.empty-view {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  color: var(--text-faint);
  font-size: 13px;
}
.empty-icon {
  font-size: 42px;
}

/* 空方案提示（添加按钮在下方常驻） */
.empty-steps {
  max-width: 880px;
  font-size: 12.5px;
  color: var(--text-faint);
  padding: 4px 2px 10px;
}

.mini-btn {
  border: 1px solid var(--border);
  background: transparent;
  color: var(--text-dim);
  border-radius: 4px;
  padding: 2px 8px;
  font-size: 11.5px;
  cursor: pointer;
  white-space: nowrap;
  transition: all 0.15s;
}
.mini-btn:hover {
  color: var(--primary-bright);
  border-color: var(--primary);
  background: var(--bg-hover);
}
</style>
