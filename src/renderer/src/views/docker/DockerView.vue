<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { NButton, NIcon, NInput, NModal, NSwitch, useMessage } from 'naive-ui'
import { CubeOutline, RefreshOutline, SearchOutline, TerminalOutline } from '@vicons/ionicons5'
import type { DockerContainer, DockerDetectResult, TabInfo } from '@shared/types'
import { useAppStore } from '../../stores/app'
import { useTabsStore } from '../../stores/tabs'
import { onAppEvent, formatBytes, formatTime, timeAgo } from '../../utils'
import DockerImagesPanel from './DockerImagesPanel.vue'
import DockerVolumesPanel from './DockerVolumesPanel.vue'
import DockerNetworksPanel from './DockerNetworksPanel.vue'
import DockerDetailDrawer from './DockerDetailDrawer.vue'

const props = defineProps<{ tab: TabInfo }>()

const appStore = useAppStore()
const tabsStore = useTabsStore()
const message = useMessage()

/** 当前子页（检测通过后展示） */
const subPage = ref<'containers' | 'images' | 'volumes' | 'networks'>('containers')
/** 容器详情抽屉目标（空 = 关闭） */
const detailId = ref('')

/** 环境检测结果（null=检测中） */
const detect = ref<DockerDetectResult | null>(null)
/** 容器列表 */
const containers = ref<DockerContainer[]>([])
/** 列表加载中 */
const loading = ref(false)
/** 列表错误（轮询失败时展示，不弹窗打扰） */
const listError = ref('')
/** 关键字过滤（容器名/镜像/compose 项目） */
const keyword = ref('')
/** 状态过滤 */
const stateFilter = ref<'all' | 'running' | 'stopped'>('all')
/** 自动刷新（默认开） */
const autoRefresh = ref(true)
/** 操作进行中的容器 ID 集合（防重复点击；支持多容器并行操作） */
const busyIds = reactive(new Set<string>())

// ============ 日志抽屉 ============

/** 日志抽屉目标容器 */
const logTarget = ref<DockerContainer | null>(null)
/** 日志行缓冲（原始行，含 docker -t 时间戳；批量刷到响应式视图，避免每个 chunk 触发全量渲染） */
let logBuf: string[] = []
const logLines = ref<string[]>([])
/** 日志流是否已结束（容器删除/连接断开） */
const logEnded = ref('')
/** 跟随滚动 */
const logFollow = ref(true)
/** 日志过滤关键字 */
const logFilter = ref('')
const logBodyEl = ref<HTMLElement | null>(null)
/** 日志缓冲上限（行），超出丢头部防内存膨胀 */
const LOG_MAX_LINES = 2000
/** 日志抽屉一次渲染的最大行数（过滤后取尾部窗口，避免 2000 行全量 VNode） */
const LOG_VIEW_MAX = 600

// ============ 删除确认 ============

/** 删除确认目标容器 */
const delTarget = ref<DockerContainer | null>(null)
/** 用户输入的确认容器名 */
const delInput = ref('')

// ============ 数据加载 ============

/** 视图存活标志（卸载后停止轮询/忽略迟到响应） */
let alive = true
/** 轮询定时器 */
let pollTimer: ReturnType<typeof setInterval> | null = null
/** 请求序号：慢响应晚到时不能覆盖更新的列表/检测结果 */
let refreshSeq = 0
let detectSeq = 0
/** 日志批量刷新定时器 */
let logFlushTimer: ReturnType<typeof setTimeout> | null = null
let pendingLogText = ''

/** 环境检测（视图打开 + 手动重试） */
async function runDetect(): Promise<void> {
  const seq = ++detectSeq
  detect.value = null
  let result: DockerDetectResult
  try {
    result = await window.api.dockerDetect({ id: props.tab.serverId })
  } catch (e) {
    result = { ok: false, version: '', reason: 'error', error: String(e) }
  }
  if (!alive || seq !== detectSeq) return
  detect.value = result
  if (result.ok) {
    void refresh(false)
    // 检测通过才开始轮询（默认开的自动刷新，否则列表永远只加载一次）
    resetPoll()
    // 后台事件流（容器异常退出系统通知的数据源，无页面 UI）
    void window.api.dockerEventsToggle({ serverId: props.tab.serverId, enabled: true }).catch(() => undefined)
  }
}

/** 刷新容器列表（请求序号防乱序覆盖：慢的旧响应晚到直接丢弃） */
async function refresh(showLoading: boolean): Promise<void> {
  const seq = ++refreshSeq
  if (showLoading) loading.value = true
  try {
    const list = await window.api.dockerList({ id: props.tab.serverId })
    if (!alive || seq !== refreshSeq) return
    containers.value = list
    listError.value = ''
  } catch (e) {
    if (!alive || seq !== refreshSeq) return
    listError.value = String(e)
  } finally {
    if (seq === refreshSeq) loading.value = false
  }
}

/** 重排轮询（开关/连接状态变化时调用） */
function resetPoll(): void {
  if (pollTimer) clearInterval(pollTimer)
  pollTimer = null
  if (autoRefresh.value && detect.value?.ok) {
    pollTimer = setInterval(() => {
      if (!document.hidden) void refresh(false)
    }, 5000)
  }
}

// ============ 容器操作 ============

/** 生命周期操作：成功后立即刷新并提示 */
async function doAction(c: DockerContainer, action: 'start' | 'stop' | 'restart' | 'remove'): Promise<void> {
  if (busyIds.has(c.id)) return
  busyIds.add(c.id)
  try {
    const r = await window.api.dockerAction({ serverId: props.tab.serverId, containerId: c.id, action })
    if (r.ok) {
      const names: Record<typeof action, string> = { start: '已启动', stop: '已停止', restart: '已重启', remove: '已删除' }
      message.success(`${c.name} ${names[action]}`)
      await refresh(false)
    } else {
      message.error(r.error || '操作失败')
    }
  } catch (e) {
    message.error(`${c.name} 操作失败：${e instanceof Error ? e.message : String(e)}`)
  } finally {
    busyIds.delete(c.id)
  }
}

/** 打开容器 exec 终端（新终端标签，bash 优先回退 sh） */
function openExecTerminal(c: DockerContainer): void {
  void tabsStore.open(props.tab.serverId, 'terminal', {
    title: `${c.name} 容器终端`,
    execCommand: `docker exec -it ${c.id} sh -c 'command -v bash >/dev/null 2>&1 && exec bash || exec sh'`
  })
}

// ============ 日志流 ============

/** 当前日志流的 logKey */
const logKey = computed(() => (logTarget.value ? `${props.tab.serverId}:${logTarget.value.id}` : ''))

/** 末行是否为跨 chunk 未完成行（等待下一块续拼） */
let logPartial = false

/** 打开日志抽屉并开始跟随 */
async function openLogs(c: DockerContainer): Promise<void> {
  const oldKey = logKey.value
  if (oldKey && oldKey !== `${props.tab.serverId}:${c.id}`) {
    void window.api.dockerLogsStop({ logKey: oldKey }).catch(() => undefined)
  }
  if (logFlushTimer) {
    clearTimeout(logFlushTimer)
    logFlushTimer = null
  }
  pendingLogText = ''
  logTarget.value = c
  logBuf = []
  logLines.value = []
  logPartial = false
  logEnded.value = ''
  logFilter.value = ''
  logFollow.value = true
  try {
    await window.api.dockerLogsStart({ serverId: props.tab.serverId, containerId: c.id, tail: 200 })
  } catch (e) {
    logEnded.value = String(e)
  }
}

/** 关闭日志抽屉（停掉流） */
function closeLogs(): void {
  if (logKey.value) void window.api.dockerLogsStop({ logKey: logKey.value }).catch(() => undefined)
  if (logFlushTimer) {
    clearTimeout(logFlushTimer)
    logFlushTimer = null
  }
  pendingLogText = ''
  logTarget.value = null
}

/** 日志行是否通过过滤 */
function logLineMatch(line: string): boolean {
  const k = logFilter.value.trim()
  return !k || line.toLowerCase().includes(k.toLowerCase())
}

/** 过滤后的日志（渲染用，只渲染最后 LOG_VIEW_MAX 行，避免大数组全量 VNode） */
const logVisible = computed(() => {
  const list = logLines.value.filter(logLineMatch)
  return list.length > LOG_VIEW_MAX ? list.slice(-LOG_VIEW_MAX) : list
})

/** 高亮分段：按过滤关键字把一行拆成 [普通/命中] 片段（不区分大小写），无关键字整行返回 */
function highlightParts(line: string): Array<{ t: string; hl: boolean }> {
  const k = logFilter.value.trim()
  if (!k) return [{ t: line, hl: false }]
  const lower = line.toLowerCase()
  const kl = k.toLowerCase()
  const parts: Array<{ t: string; hl: boolean }> = []
  let from = 0
  let idx = lower.indexOf(kl, from)
  while (idx >= 0) {
    if (idx > from) parts.push({ t: line.slice(from, idx), hl: false })
    parts.push({ t: line.slice(idx, idx + k.length), hl: true })
    from = idx + k.length
    idx = lower.indexOf(kl, from)
  }
  if (from < line.length) parts.push({ t: line.slice(from), hl: false })
  return parts
}

/** 跟随滚动到底部 */
function scrollLogBottom(): void {
  const el = logBodyEl.value
  if (el) el.scrollTop = el.scrollHeight
}

/**
 * 日志块按 \n 分行入缓冲：
 * chunk 可能在一行中间截断（logPartial 标记末行未完成，下一块首段续拼）。
 * 高频日志先攒在 pendingLogText，80ms 批量刷新一次响应式数组，避免每个 chunk 触发全量渲染。
 */
function flushLogBatch(): void {
  logFlushTimer = null
  if (!pendingLogText) return
  const chunk = pendingLogText
  pendingLogText = ''
  const parts = chunk.split('\n')
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i]
    const isLast = i === parts.length - 1
    if (!isLast) {
      // 段以 \n 结束：行在此完结
      if (logPartial && logBuf.length) logBuf[logBuf.length - 1] += seg
      else logBuf.push(seg)
      logPartial = false
    } else if (seg !== '') {
      // 尾段无换行：跨 chunk 的不完整行
      if (logPartial && logBuf.length) logBuf[logBuf.length - 1] += seg
      else {
        logBuf.push(seg)
        logPartial = true
      }
    }
    // 尾段为空串：chunk 以 \n 结束，无残留
  }
  // 缓冲上限
  if (logBuf.length > LOG_MAX_LINES) {
    logBuf.splice(0, logBuf.length - LOG_MAX_LINES)
  }
  logLines.value = logBuf.slice()
  if (logFollow.value) void nextTick(scrollLogBottom)
}

function appendLogChunk(chunk: string): void {
  pendingLogText += chunk
  if (!logFlushTimer) logFlushTimer = setTimeout(flushLogBatch, 80)
}

// ============ 删除确认 ============

const delConfirmable = computed(() => delTarget.value !== null && delInput.value.trim() === delTarget.value.name)

function askRemove(c: DockerContainer): void {
  delTarget.value = c
  delInput.value = ''
}

async function confirmRemove(): Promise<void> {
  const c = delTarget.value
  if (!c) return
  delTarget.value = null
  await doAction(c, 'remove')
}

// ============ 展示辅助 ============

/** 状态中文与颜色 */
function stateInfo(c: DockerContainer): { text: string; cls: string } {
  switch (c.state) {
    case 'running':
      return { text: '运行中', cls: 'run' }
    case 'exited':
      return { text: '已停止', cls: 'stop' }
    case 'paused':
      return { text: '已暂停', cls: 'stop' }
    case 'created':
      return { text: '已创建', cls: 'stop' }
    case 'restarting':
      return { text: '重启中', cls: 'run' }
    case 'dead':
      return { text: '已死亡', cls: 'died' }
    default:
      return { text: c.state, cls: 'stop' }
  }
}

/** 是否运行中（决定哪些操作可用） */
const isRunning = (c: DockerContainer): boolean => c.state === 'running'

/** 端口映射展示拆分：首个 + 剩余数量（悬停 title 看全量） */
function portsSummary(ports: string): { first: string; more: number } {
  if (!ports) return { first: '', more: 0 }
  const list = ports
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  return { first: list[0] ?? '', more: Math.max(0, list.length - 1) }
}

/** 过滤后的容器列表 */
const filtered = computed(() => {
  const k = keyword.value.trim().toLowerCase()
  return containers.value.filter((c) => {
    if (stateFilter.value === 'running' && !isRunning(c)) return false
    if (stateFilter.value === 'stopped' && isRunning(c)) return false
    if (!k) return true
    return (
      c.name.toLowerCase().includes(k) ||
      c.image.toLowerCase().includes(k) ||
      c.composeProject.toLowerCase().includes(k)
    )
  })
})

// ============ 生命周期 ============

/** 事件退订集合（每次挂载都会重新订阅，卸载必须退订，否则监听器随切标签次数累积） */
const unsubs: Array<() => void> = []

onMounted(() => {
  void runDetect()
  unsubs.push(
    // 日志流输出（按 logKey 过滤）
    onAppEvent('docker:logs', (e) => {
      if (e.logKey !== logKey.value || !logTarget.value) return
      appendLogChunk(e.data)
    }),
    // 日志流结束
    onAppEvent('docker:logs-end', (e) => {
      if (e.logKey !== logKey.value) return
      logEnded.value = e.reason
    }),
    // 连接状态：断开后停止轮询，恢复后重检
    onAppEvent('conn:status', (e) => {
      if (e.serverId !== props.tab.serverId) return
      if (e.status === 'connected') {
        void runDetect()
      } else {
        if (pollTimer) clearInterval(pollTimer)
        pollTimer = null
      }
    })
  )
})

// 自动刷新开关变化
watch(autoRefresh, resetPoll)

onBeforeUnmount(() => {
  alive = false
  for (const u of unsubs) u()
  unsubs.length = 0
  if (pollTimer) clearInterval(pollTimer)
  if (logFlushTimer) clearTimeout(logFlushTimer)
  if (logKey.value) void window.api.dockerLogsStop({ logKey: logKey.value }).catch(() => undefined)
  // 关闭后台事件流（异常退出通知随视图走）
  void window.api.dockerEventsToggle({ serverId: props.tab.serverId, enabled: false }).catch(() => undefined)
})
</script>

<template>
  <div class="docker-view">
    <!-- ===== 工具栏 ===== -->
    <div class="d-toolbar">
      <div class="row">
        <span class="title">{{ appStore.serverName(props.tab.serverId) }} · Docker 容器</span>
        <span v-if="detect?.ok" class="pill ok"><span class="dot" />Docker {{ detect.version || '?' }} · 环境正常</span>
      </div>
      <div v-if="detect?.ok" class="row">
        <n-input v-model:value="keyword" size="small" placeholder="搜索容器 / 镜像" clearable class="search">
          <template #prefix><n-icon :size="13"><SearchOutline /></n-icon></template>
        </n-input>
        <div class="filter-group">
          <button :class="{ active: stateFilter === 'all' }" @click="stateFilter = 'all'">全部</button>
          <button :class="{ active: stateFilter === 'running' }" @click="stateFilter = 'running'">运行中</button>
          <button :class="{ active: stateFilter === 'stopped' }" @click="stateFilter = 'stopped'">已停止</button>
        </div>
        <label class="auto-refresh">
          <n-switch v-model:value="autoRefresh" size="small" />
          <span>自动刷新</span>
        </label>
        <n-button size="small" :loading="loading" @click="refresh(true)">
          <template #icon><n-icon><RefreshOutline /></n-icon></template>
          刷新
        </n-button>
      </div>
    </div>

    <!-- ===== 检测中 ===== -->
    <div v-if="detect === null" class="center-tip">正在检测 Docker 环境…</div>

    <!-- ===== 权限不足 ===== -->
    <template v-else-if="detect.reason === 'no-permission'">
      <div class="alert warn">当前用户（{{ appStore.serverName(props.tab.serverId) }} 的登录用户）不在 docker 组，docker ps 返回 permission denied</div>
      <div class="center-block">
        <n-icon :size="38" class="big-ic"><CubeOutline /></n-icon>
        <div class="cb-title">无法获取容器列表</div>
        <div class="cb-sub">需要在服务器上具备 Docker 命令权限</div>
        <code class="cmd">sudo usermod -aG docker $USER</code>
        <n-button size="small" @click="runDetect">重新检测</n-button>
      </div>
    </template>

    <!-- ===== 未安装 / 其他错误 ===== -->
    <template v-else-if="!detect.ok">
      <div class="center-block">
        <n-icon :size="38" class="big-ic"><CubeOutline /></n-icon>
        <div class="cb-title">{{ detect.reason === 'not-installed' ? '未检测到 Docker' : 'Docker 环境异常' }}</div>
        <div class="cb-sub">
          {{
            detect.reason === 'not-installed'
              ? '该服务器未安装 Docker 或未加入 PATH，无法使用容器管理'
              : detect.error || '环境检测失败'
          }}
        </div>
        <code v-if="detect.reason === 'not-installed'" class="cmd">curl -fsSL https://get.docker.com | sh</code>
        <n-button size="small" @click="runDetect">重新检测</n-button>
      </div>
    </template>

    <!-- ===== 主内容（子页签：容器 / 镜像 / 卷 / 网络 / 事件） ===== -->
    <template v-else>
      <div class="subtabs">
        <button class="subtab" :class="{ active: subPage === 'containers' }" @click="subPage = 'containers'">
          容器 <span class="sbadge">{{ containers.length }}</span>
        </button>
        <button class="subtab" :class="{ active: subPage === 'images' }" @click="subPage = 'images'">镜像</button>
        <button class="subtab" :class="{ active: subPage === 'volumes' }" @click="subPage = 'volumes'">卷</button>
        <button class="subtab" :class="{ active: subPage === 'networks' }" @click="subPage = 'networks'">网络</button>
      </div>

      <!-- 容器页 -->
      <div v-if="subPage === 'containers'" class="container-page">
        <div v-if="listError" class="alert err">{{ listError }}</div>
      <div v-if="!filtered.length && !listError" class="center-tip">
        {{ containers.length ? '没有符合过滤条件的容器' : '该服务器上还没有容器' }}
      </div>
      <div v-else class="table-card">
        <table>
          <thead>
            <tr>
              <th style="width: 15%">容器</th>
              <th style="width: 13.5%">镜像</th>
              <th style="width: 10.5%">端口映射</th>
              <th style="width: 9%">CPU</th>
              <th style="width: 12.5%">内存</th>
              <th style="width: 11.5%">状态</th>
              <th style="width: 132px">创建时间</th>
              <th style="width: 176px">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="c in filtered" :key="c.id">
              <td>
                <div class="cname-wrap" :title="c.name">
                  <span class="cname c-link" @click="detailId = c.id"><span class="st" :class="stateInfo(c).cls" />{{ c.name }}</span>
                  <span v-if="c.composeProject" class="ctag" :title="`compose 项目：${c.composeProject}`">{{ c.composeProject }}</span>
                </div>
              </td>
              <td class="mono"><span class="ellipsis" :title="c.image">{{ c.image }}</span></td>
              <td>
                <span v-if="c.ports" class="mono dim ellipsis" :title="c.ports">
                  {{ portsSummary(c.ports).first }}
                  <span v-if="portsSummary(c.ports).more" class="ports-more">+{{ portsSummary(c.ports).more }}</span>
                </span>
                <span v-else class="dim">—</span>
              </td>
              <td>
                <div v-if="c.cpuPercent !== undefined" class="cpu-cell" :title="`CPU ${c.cpuPercent}%`">
                  <span class="cpu-bar" :class="{ warn: c.cpuPercent > 60 }"><i :style="{ width: Math.min(100, c.cpuPercent) + '%' }" /></span>
                  <span class="mono stat-num" :class="{ warn: c.cpuPercent > 60 }">{{ c.cpuPercent.toFixed(1) }}%</span>
                </div>
                <span v-else class="dim">—</span>
              </td>
              <td>
                <span v-if="c.memUsedBytes !== undefined" class="mono stat-num ellipsis" :title="c.memLimitBytes ? `${formatBytes(c.memUsedBytes)} / ${formatBytes(c.memLimitBytes)}` : formatBytes(c.memUsedBytes)">
                  {{ formatBytes(c.memUsedBytes) }}
                  <span v-if="c.memLimitBytes" class="mem-limit">/ {{ formatBytes(c.memLimitBytes) }}</span>
                </span>
                <span v-else class="dim">—</span>
              </td>
              <td>
                <span class="status-cell ellipsis" :class="stateInfo(c).cls" :title="c.statusText">● {{ c.statusText || stateInfo(c).text }}</span>
              </td>
              <td class="dim time-cell mono" :title="c.createdAt ? `${formatTime(c.createdAt)}（${timeAgo(c.createdAt)}）` : ''">{{ c.createdAt ? formatTime(c.createdAt) : '—' }}</td>
              <td>
                <div class="op-group">
                  <button class="op" @click="openLogs(c)">日志</button>
                  <button class="op" :disabled="!isRunning(c) || busyIds.has(c.id)" @click="openExecTerminal(c)">
                    <n-icon :size="11" style="vertical-align: -1px"><TerminalOutline /></n-icon> 终端
                  </button>
                  <button class="op" :disabled="!isRunning(c) || busyIds.has(c.id)" @click="doAction(c, 'restart')">重启</button>
                  <button v-if="isRunning(c)" class="op warn" :disabled="busyIds.has(c.id)" @click="doAction(c, 'stop')">停止</button>
                  <button v-else class="op" :disabled="c.state === 'removing' || busyIds.has(c.id)" @click="doAction(c, 'start')">启动</button>
                  <button class="op warn" :disabled="busyIds.has(c.id)" @click="askRemove(c)">删除</button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      </div>

      <!-- 镜像 / 卷 / 网络子页 -->
      <DockerImagesPanel v-else-if="subPage === 'images'" :server-id="props.tab.serverId" />
      <DockerVolumesPanel v-else-if="subPage === 'volumes'" :server-id="props.tab.serverId" />
      <DockerNetworksPanel v-else-if="subPage === 'networks'" :server-id="props.tab.serverId" />
    </template>

    <!-- 容器详情抽屉 -->
    <DockerDetailDrawer :container-id="detailId" :server-id="props.tab.serverId" @close="detailId = ''" />

    <!-- ===== 日志抽屉 ===== -->
    <div class="logs-mask" v-if="logTarget" @click="closeLogs" />
    <div class="logs-drawer" v-if="logTarget">
      <div class="logs-head">
        <span class="lt">容器日志</span>
        <span class="lc mono">{{ logTarget.name }}</span>
        <div class="spacer" />
        <label class="follow"><input v-model="logFollow" type="checkbox" />跟随</label>
        <input v-model="logFilter" class="log-filter" placeholder="过滤…" />
        <button class="logs-close" @click="closeLogs">✕ 关闭</button>
      </div>
      <div class="logs-body" ref="logBodyEl">
        <div v-if="!logVisible.length" class="logs-empty">{{ logEnded || '等待日志输出…' }}</div>
        <div v-for="(line, i) in logVisible" :key="i" class="log-line">
          <template v-for="(seg, j) in highlightParts(line)" :key="j">
            <mark v-if="seg.hl" class="hl">{{ seg.t }}</mark>
            <template v-else>{{ seg.t }}</template>
          </template>
        </div>
      </div>
      <div class="logs-foot mono">
        <span>--tail 200 · -f 跟随中</span>
        <span v-if="logEnded" class="logs-ended">{{ logEnded }}</span>
        <span class="spacer" />
        <span>{{ logVisible.length }} 行</span>
      </div>
    </div>

    <!-- ===== 删除确认 ===== -->
    <n-modal :show="delTarget !== null" @update:show="(v: boolean) => !v && (delTarget = null)">
      <div class="del-modal">
        <div class="del-title">⚠ 删除容器</div>
        <p v-if="delTarget && isRunning(delTarget)" class="del-running">
          容器<b>正在运行</b>，将强制停止并删除。
        </p>
        <p>
          即将删除容器 <code class="mono">{{ delTarget?.name }}</code
          >，该操作<b>不可恢复</b>，容器内未挂载卷的数据将一并丢失。
        </p>
        <input
          v-model="delInput"
          class="del-input mono"
          placeholder="输入容器名以确认删除"
          @keydown.enter="delConfirmable && confirmRemove()"
        />
        <div class="del-foot">
          <n-button size="small" @click="delTarget = null">取消</n-button>
          <n-button size="small" type="error" :disabled="!delConfirmable" @click="confirmRemove">确认删除</n-button>
        </div>
      </div>
    </n-modal>
  </div>
</template>

<style scoped>
.docker-view {
  display: flex;
  flex-direction: column;
  gap: 12px;
  height: 100%;
  padding: 14px 16px;
  overflow: hidden;
  position: relative;
}

/* ===== 工具栏（两行：标题+环境标识 / 过滤+刷新控件） ===== */
.d-toolbar {
  display: flex;
  flex-direction: column;
  gap: 10px;
  flex-shrink: 0;
}
.d-toolbar .row {
  display: flex;
  align-items: center;
  gap: 10px;
}
.d-toolbar .title {
  font-size: 14px;
  font-weight: 600;
}
.pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  padding: 2px 10px;
  border-radius: 999px;
}
.pill.ok {
  color: var(--primary-bright);
  background: color-mix(in srgb, var(--primary) 12%, transparent);
}
.pill .dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
}
.spacer {
  flex: 1;
}
.search {
  width: 190px;
}
.filter-group {
  display: flex;
  border: 1px solid var(--border);
  border-radius: 5px;
  overflow: hidden;
}
.filter-group button {
  border: none;
  background: var(--bg-panel);
  color: var(--text-dim);
  padding: 4px 12px;
  font-size: 12px;
  cursor: pointer;
}
.filter-group button.active {
  background: var(--primary);
  color: #fff;
}
.auto-refresh {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--text-dim);
  cursor: pointer;
}

/* ===== 居中提示/空态 ===== */
.center-tip {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text-faint);
  font-size: 13px;
}
.center-block {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
}
.big-ic {
  color: var(--text-faint);
}
.cb-title {
  font-size: 15px;
  font-weight: 600;
}
.cb-sub {
  font-size: 12.5px;
  color: var(--text-dim);
  max-width: 420px;
  text-align: center;
}
.cmd {
  font-family: Consolas, 'Cascadia Code', monospace;
  font-size: 12px;
  background: var(--bg-hover);
  border: 1px solid var(--border);
  padding: 4px 12px;
  border-radius: 4px;
}

/* ===== 提示条 ===== */
.alert {
  font-size: 12.5px;
  padding: 8px 14px;
  border-radius: 5px;
  flex-shrink: 0;
}

/* ===== 子页签（容器/镜像/卷/网络/事件） ===== */
.subtabs {
  display: flex;
  gap: 2px;
  border-bottom: 1px solid var(--border);
  flex-shrink: 0;
}
.subtab {
  padding: 6px 13px;
  font-size: 12.5px;
  color: var(--text-dim);
  cursor: pointer;
  border: none;
  background: none;
  border-bottom: 2px solid transparent;
  margin-bottom: -1px;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.subtab:hover {
  color: var(--primary);
}
.subtab.active {
  color: var(--primary-bright);
  font-weight: 500;
  border-bottom-color: var(--primary);
}
.sbadge {
  font-size: 10.5px;
  background: var(--bg-hover);
  color: var(--text-dim);
  border-radius: 8px;
  padding: 0 6px;
  border: 1px solid var(--border);
}
.container-page {
  display: flex;
  flex-direction: column;
  gap: 12px;
  flex: 1;
  min-height: 0;
}

/* CPU/内存列 */
.cpu-cell {
  display: flex;
  align-items: center;
  gap: 6px;
}
.cpu-bar {
  width: 40px;
  height: 5px;
  border-radius: 3px;
  background: var(--bg-hover);
  overflow: hidden;
  flex-shrink: 0;
}
.cpu-bar i {
  display: block;
  height: 100%;
  background: var(--primary);
  border-radius: 3px;
}
.cpu-bar.warn i {
  background: var(--warn);
}
.mem-limit {
  color: var(--text-faint);
  font-size: 11px;
}
/* CPU/内存数值：主文字色加粗（限制度保持小灰字），灰底色在浅色主题下看不清 */
.stat-num {
  color: var(--text);
  font-size: 12px;
  font-weight: 600;
}
.stat-num.warn {
  color: var(--warn);
}
/* 创建时间：固定列宽内完整显示（98px 覆盖最长文案"23 小时前"），不省略不换行 */
.time-cell {
  white-space: nowrap;
}
.c-link {
  cursor: pointer;
  color: var(--primary-bright);
}
.c-link:hover {
  text-decoration: underline;
}
.alert.warn {
  color: var(--warn);
  background: color-mix(in srgb, var(--warn) 10%, transparent);
}
.alert.err {
  color: var(--danger);
  background: color-mix(in srgb, var(--danger) 8%, transparent);
}

/* ===== 容器表格（fixed 布局：列宽严格生效，长内容省略不撑开行高） ===== */
.table-card {
  flex: 1;
  overflow: auto;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-panel);
}
table {
  width: 100%;
  /* fixed 布局：列宽严格受控，表格永不溢出；长内容单行省略+悬停看全量 */
  table-layout: fixed;
  border-collapse: collapse;
}
/* 单行省略（配合单元格 title 悬停看全量） */
.ellipsis {
  display: block;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
th {
  position: sticky;
  top: 0;
  z-index: 1;
  text-align: left;
  font-weight: 500;
  font-size: 12px;
  color: var(--text-dim);
  background: var(--bg-panel);
  padding: 8px 14px;
  border-bottom: 1px solid var(--border);
}
td {
  padding: 9px 10px;
  border-bottom: 1px solid var(--border);
  font-size: 12.5px;
  vertical-align: middle;
  overflow: hidden;
}
tbody tr:hover {
  background: var(--bg-hover);
}
tbody tr:last-child td {
  border-bottom: none;
}
.mono {
  font-family: Consolas, 'Cascadia Code', monospace;
  font-size: 12px;
}
.dim {
  color: var(--text-dim);
}
.cname-wrap {
  display: flex;
  align-items: center;
  gap: 8px;
  overflow: hidden;
}
.cname {
  font-weight: 500;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.st {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex-shrink: 0;
}
.st.run {
  background: var(--primary);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--primary) 18%, transparent);
}
.st.stop {
  background: var(--text-faint);
}
.st.died {
  background: var(--danger);
}
.ctag {
  font-size: 11px;
  padding: 0 7px;
  border-radius: 3px;
  background: var(--bg-hover);
  color: var(--text-dim);
  border: 1px solid var(--border);
  flex-shrink: 0;
  white-space: nowrap;
}
/* 端口映射 "+N" 徽标（完整列表见单元格 title） */
.ports-more {
  display: inline-block;
  font-size: 10.5px;
  padding: 0 5px;
  border-radius: 8px;
  margin-left: 4px;
  background: var(--bg-hover);
  border: 1px solid var(--border);
  color: var(--text-dim);
  vertical-align: 1px;
}
.status-cell.run {
  color: var(--primary-bright);
}
.status-cell.stop {
  color: var(--text-dim);
}
.status-cell.died {
  color: var(--danger);
}
.op-group {
  display: flex;
  gap: 2px;
}
.op {
  border: none;
  background: none;
  color: var(--text-dim);
  font-size: 12px;
  padding: 3px 7px;
  border-radius: 4px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  white-space: nowrap;
  flex-shrink: 0;
}
.op:hover:not(:disabled) {
  background: color-mix(in srgb, var(--primary) 12%, transparent);
  color: var(--primary-bright);
}
.op.warn:hover:not(:disabled) {
  background: color-mix(in srgb, var(--danger) 10%, transparent);
  color: var(--danger);
}
.op:disabled {
  opacity: 0.35;
  cursor: default;
}

/* ===== 日志抽屉 ===== */
.logs-mask {
  position: absolute;
  inset: 0;
  background: rgba(0, 0, 0, 0.25);
  z-index: 10;
}
.logs-drawer {
  position: absolute;
  top: 0;
  right: 0;
  width: min(560px, 70%);
  height: 100%;
  background: #1c1d20;
  z-index: 11;
  display: flex;
  flex-direction: column;
  box-shadow: -6px 0 24px rgba(0, 0, 0, 0.35);
}
.logs-head {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 14px;
  background: #232529;
  border-bottom: 1px solid #33363b;
  color: #e5e7ea;
  flex-shrink: 0;
}
.logs-head .lt {
  font-size: 13px;
  font-weight: 500;
}
.logs-head .lc {
  font-size: 11.5px;
  color: #8b8e94;
}
.follow {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  color: #b9bcc2;
  cursor: pointer;
  white-space: nowrap;
}
.log-filter {
  width: 140px;
  background: #2a2c31;
  border: 1px solid #3a3d43;
  border-radius: 4px;
  color: #c9ccd1;
  font-size: 12px;
  padding: 4px 9px;
  outline: none;
}
.logs-close {
  border: 1px solid #3a3d43;
  background: #2a2c31;
  color: #c9ccd1;
  border-radius: 4px;
  font-size: 12px;
  padding: 4px 10px;
  cursor: pointer;
  white-space: nowrap;
}
.logs-close:hover {
  border-color: var(--danger);
  color: #e0647c;
}
.logs-body {
  flex: 1;
  overflow-y: auto;
  padding: 10px 14px;
  font-family: Consolas, 'Cascadia Code', monospace;
  font-size: 12px;
  line-height: 1.7;
  color: #cfd3d8;
  white-space: pre-wrap;
  word-break: break-all;
}
.logs-empty {
  color: #6f7378;
  padding: 20px 0;
  text-align: center;
}
/* 日志搜索命中高亮（深色抽屉里黄底黑字，醒目且不刺眼） */
.hl {
  background: #ffe45c;
  color: #1c1d20;
  border-radius: 2px;
  padding: 0 1px;
}
.logs-foot {
  display: flex;
  gap: 12px;
  padding: 7px 14px;
  background: #232529;
  border-top: 1px solid #33363b;
  color: #8b8e94;
  font-size: 11px;
  flex-shrink: 0;
}
.logs-ended {
  color: #e0a84e;
}

/* ===== 删除确认 ===== */
.del-modal {
  width: 420px;
  background: var(--bg-panel);
  border-radius: 8px;
  padding: 20px 22px;
}
.del-title {
  font-size: 15px;
  font-weight: 600;
  margin-bottom: 12px;
}
.del-modal p {
  font-size: 12.5px;
  color: var(--text-dim);
  line-height: 1.7;
}
.del-running {
  color: var(--warn);
  margin-bottom: 6px;
}
.del-input {
  width: 100%;
  margin-top: 14px;
  padding: 7px 10px;
  border: 1px solid var(--border);
  border-radius: 5px;
  background: var(--bg);
  color: var(--text);
  font-size: 12.5px;
  outline: none;
}
.del-input:focus {
  border-color: var(--primary);
}
.del-foot {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 18px;
}
</style>
