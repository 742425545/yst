<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { NButton, NCheckbox, NInput, useMessage } from 'naive-ui'
import type { TabInfo } from '@shared/types'
import { useLogsStore, type LogUiSession } from '../../stores/logs'
import { useNavStore } from '../../stores/nav'

const props = defineProps<{ tab: TabInfo }>()

const logsStore = useLogsStore()
const navStore = useNavStore()
const message = useMessage()

/** 消费"打开日志跟踪"导航请求（SFTP 右键跳转过来，带路径自动开跟踪） */
const pendingPath = navStore.consumeLog(props.tab.serverId)

/** 该服务器的全部会话 */
const sessions = computed(() => logsStore.ofServer(props.tab.serverId))
/** 当前选中会话 */
const current = computed<LogUiSession | null>(() => logsStore.selectedOf(props.tab.serverId))
/** 新会话路径输入 */
const newPath = ref(logsStore.lastPathOf(props.tab.serverId))

/** 开始新跟踪（路径空不给开） */
async function addSession(): Promise<void> {
  const path = newPath.value.trim()
  if (!path) {
    message.warning('请输入日志文件路径')
    return
  }
  await logsStore.start(props.tab.serverId, path)
}

// 无选中时默认选最新一个（首个会话创建后 start 已选中，这里兜底覆盖关掉选中会话等场景）
watch(
  () => sessions.value.length,
  () => {
    if (!current.value && sessions.value.length) {
      logsStore.select(props.tab.serverId, sessions.value[sessions.value.length - 1].sessionId)
    }
  },
  { immediate: true }
)

// 从 SFTP/命令面板带路径跳转进来：自动开始跟踪（切会话/复挂载的滚底由 sessionId watch 处理）
onMounted(() => {
  if (pendingPath) void logsStore.start(props.tab.serverId, pendingPath)
})

// ============ 当前会话的展示 ============

/** 过滤（空 = 不过滤） */
const filter = ref('')
const filterRegex = ref(false)

/** 命中过滤的行（过滤跑在全量缓冲上，不限显示窗口） */
const filteredLines = computed<string[]>(() => {
  const s = current.value
  if (!s) return []
  if (!filter.value) return s.lines
  try {
    if (filterRegex.value) {
      // 限制长度并拒绝明显的嵌套量词，降低灾难性回溯把渲染进程卡死的风险
      if (filter.value.length > 100 || /\([^)]*[*+][^)]*\)[*+{]/.test(filter.value)) return []
      const re = new RegExp(filter.value, 'i')
      return s.lines.filter((l) => re.test(l))
    }
    const kw = filter.value.toLowerCase()
    return s.lines.filter((l) => l.toLowerCase().includes(kw))
  } catch {
    // 非法正则当无匹配，不炸视图
    return []
  }
})

/** 实际渲染的行：只画最近 1000 行（过滤后），保证高频输出不卡 DOM */
const shownLines = computed(() => filteredLines.value.slice(-1000))

/** 行级别高亮：ERROR/FATAL/Exception 红，WARN 黄 */
function lineClass(l: string): string {
  if (/\b(ERROR|FATAL|Exception|Traceback)\b/i.test(l)) return 'lv-error'
  if (/\bWARN(ING)?\b/i.test(l)) return 'lv-warn'
  return ''
}

/** 滚动容器与自动跟底 */
const scrollEl = ref<HTMLElement | null>(null)
const atBottom = ref(true)

function onScroll(): void {
  const el = scrollEl.value
  if (!el) return
  atBottom.value = el.scrollHeight - el.scrollTop - el.clientHeight < 40
}

/** 有新行且原本贴底时继续贴底 */
watch(
  () => current.value?.lines.length,
  () => {
    if (!atBottom.value) return
    void nextTick(() => {
      const el = scrollEl.value
      if (el) el.scrollTop = el.scrollHeight
    })
  }
)

// 切换会话 / 首次挂载：直接跳到最新内容（行数没变化时上面的 watch 不触发）
watch(
  () => current.value?.sessionId,
  () => {
    atBottom.value = true
    void nextTick(() => {
      const el = scrollEl.value
      if (el) el.scrollTop = el.scrollHeight
    })
  },
  { immediate: true }
)

/** 暂停/恢复切换 */
function togglePause(): void {
  const s = current.value
  if (!s) return
  if (s.paused) logsStore.resume(s.sessionId)
  else logsStore.pause(s.sessionId)
}

/** 回到底部并继续自动跟随 */
function goBottom(): void {
  const el = scrollEl.value
  if (!el) return
  el.scrollTop = el.scrollHeight
  atBottom.value = true
}

/** 路径短名（侧栏与页头用） */
function baseName(p: string): string {
  return p.split('/').filter(Boolean).pop() ?? p
}
</script>

<template>
  <div class="log-view">
    <!-- 会话侧栏 -->
    <aside class="log-side">
      <div class="side-title">日志跟踪</div>
      <div
        v-for="s in sessions"
        :key="s.sessionId"
        class="side-item"
        :class="{ active: s === current }"
        @click="logsStore.select(props.tab.serverId, s.sessionId)"
      >
        <span class="side-name" :title="s.path">{{ baseName(s.path) }}</span>
        <span class="side-dot" :class="{ paused: s.paused, dead: !!s.exitReason }" />
        <button class="side-close" title="停止跟踪" @click.stop="logsStore.stop(s.sessionId)">×</button>
      </div>
      <div class="side-new">
        <n-input
          v-model:value="newPath"
          size="tiny"
          placeholder="/var/log/xx.log"
          @keydown.enter="addSession"
        />
        <n-button size="tiny" style="margin-top: 6px" @click="addSession">跟踪</n-button>
      </div>
    </aside>

    <!-- 当前会话内容 -->
    <div class="log-main" v-if="current">
      <!-- 工具条 -->
      <div class="log-toolbar">
        <span class="log-path" :title="current.path">{{ current.path }}</span>
        <span class="log-status" :class="{ paused: current.paused, dead: !!current.exitReason }">
          {{
            current.exitReason
              ? `已结束：${current.exitReason}`
              : current.paused
                ? '已暂停（不再接收新输出）'
                : '跟踪中'
          }}
        </span>
        <n-button size="tiny" :disabled="!!current.exitReason" @click="togglePause">
          {{ current.paused ? '恢复' : '暂停' }}
        </n-button>
        <n-button size="tiny" @click="logsStore.clearBuffer(current.sessionId)">清屏</n-button>
      </div>
      <!-- 过滤条 -->
      <div class="log-filter">
        <n-input
          v-model:value="filter"
          size="tiny"
          placeholder="过滤（保留现场）"
          style="width: 200px"
          clearable
        />
        <n-checkbox v-model:checked="filterRegex" size="small">正则</n-checkbox>
        <span class="filter-count">
          {{ filter ? `命中 ${filteredLines.length} 行` : `${current.lines.length} 行` }}
          <template v-if="current.dropped">（最早 {{ current.dropped }} 行已丢弃）</template>
        </span>
      </div>
      <!-- 行区 -->
      <div class="log-lines" ref="scrollEl" @scroll="onScroll">
        <div v-for="(l, i) in shownLines" :key="i" class="log-line" :class="lineClass(l)">{{ l }}</div>
      </div>
      <!-- 回到底部 -->
      <button v-if="!atBottom" class="to-bottom" @click="goBottom">回到底部 ↓</button>
    </div>

    <!-- 空态 -->
    <div class="log-empty" v-else>
      <div class="empty-icon">📄</div>
      <div>左侧输入日志路径开始跟踪（tail -F，文件轮转后自动重跟）</div>
    </div>
  </div>
</template>

<style scoped>
.log-view {
  display: flex;
  height: 100%;
  background: var(--bg);
}
.log-side {
  width: 210px;
  flex-shrink: 0;
  border-right: 1px solid var(--border);
  background: var(--bg-panel);
  padding: 10px 8px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.side-title {
  font-size: 12px;
  color: var(--text-faint);
  padding: 0 4px 6px;
}
.side-item {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 6px;
  border-radius: 4px;
  cursor: pointer;
  font-size: 12px;
}
.side-item:hover {
  background: var(--bg-hover);
}
.side-item.active {
  background: var(--bg-active);
}
.side-name {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.side-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--primary);
  flex-shrink: 0;
}
.side-dot.paused {
  background: var(--warn);
}
.side-dot.dead {
  background: var(--text-faint);
}
.side-close {
  border: none;
  background: none;
  color: var(--text-faint);
  cursor: pointer;
  padding: 0 2px;
  font-size: 13px;
  line-height: 1;
}
.side-close:hover {
  color: var(--danger);
}
.side-new {
  margin-top: 8px;
  display: flex;
  flex-direction: column;
}
.log-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  position: relative;
}
.log-toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  border-bottom: 1px solid var(--border);
  font-size: 12px;
}
.log-path {
  font-family: Consolas, monospace;
  color: var(--text-dim);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex: 1;
}
.log-status {
  color: var(--primary);
  flex-shrink: 0;
}
.log-status.paused {
  color: var(--warn);
}
.log-status.dead {
  color: var(--text-faint);
}
.log-filter {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 10px;
  border-bottom: 1px solid var(--border);
}
.filter-count {
  font-size: 11px;
  color: var(--text-faint);
}
.log-lines {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 4px 0;
  font-family: Consolas, 'Cascadia Mono', monospace;
  font-size: 12px;
  line-height: 1.5;
  background: #16181d;
  color: #d4d7dd;
}
.log-line {
  white-space: pre;
  padding: 0 10px;
}
.log-line.lv-error {
  color: #ff7089;
}
.log-line.lv-warn {
  color: #f2c97d;
}
.to-bottom {
  position: absolute;
  bottom: 14px;
  right: 16px;
  border: 1px solid var(--border);
  background: var(--bg-panel);
  color: var(--text-dim);
  border-radius: 4px;
  padding: 3px 10px;
  font-size: 12px;
  cursor: pointer;
}
.to-bottom:hover {
  color: var(--primary-bright);
}
.log-empty {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  color: var(--text-faint);
  font-size: 12px;
}
.empty-icon {
  font-size: 30px;
}
</style>
