<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { NButton, NProgress } from 'naive-ui'
import { useAppStore } from '../../stores/app'
import { useTransfersStore } from '../../stores/transfers'
import { formatBytes, formatSpeed } from '../../utils'

const emit = defineEmits<{ (e: 'close'): void }>()

const appStore = useAppStore()
const store = useTransfersStore()

/** 队列暂停状态（暂停派发新任务，进行中的继续） */
const paused = ref(false)

onMounted(() => {
  // 面板是 v-if 挂载的：从主进程同步真实暂停状态，避免按钮与队列状态脱节
  void window.api.transferQueuePausedGet().then((v) => (paused.value = v))
})

function togglePaused(): void {
  paused.value = !paused.value
  void window.api.transferQueuePaused({ paused: paused.value })
}

/** 状态文案 */
function statusText(status: string): string {
  const map: Record<string, string> = {
    queued: '排队中',
    transferring: '传输中',
    done: '完成',
    failed: '失败',
    canceled: '已取消'
  }
  return map[status] ?? status
}

function progressOf(t: { transferredBytes: number; totalBytes: number }): number {
  if (!t.totalBytes) return 0
  return Math.min(100, (t.transferredBytes / t.totalBytes) * 100)
}

function cancel(id: string): void {
  void window.api.transferCancel({ transferId: id })
}
</script>

<template>
  <div class="panel">
    <div class="panel-header">
      <span>传输列表</span>
      <div class="header-actions">
        <n-button size="tiny" quaternary @click="togglePaused">
          {{ paused ? '继续队列' : '暂停队列' }}
        </n-button>
        <n-button size="tiny" quaternary @click="store.clearFinished()">清理已完成</n-button>
        <n-button size="tiny" quaternary @click="emit('close')">收起</n-button>
      </div>
    </div>
    <div class="panel-body">
      <div v-if="!store.tasks.length" class="empty">暂无传输任务</div>
      <div v-for="t in [...store.tasks].reverse()" :key="t.id" class="row">
        <span class="dir" :class="t.direction">{{ t.direction === 'upload' ? '↑' : '↓' }}</span>
        <div class="mid">
          <div class="line1">
            <span class="name" :title="t.localPath">{{ t.fileName }}</span>
            <span class="server">{{ appStore.serverName(t.serverId) }}</span>
            <span class="status" :class="t.status">{{ statusText(t.status) }}</span>
          </div>
          <n-progress
            type="line"
            :percentage="progressOf(t)"
            :show-indicator="false"
            :status="t.status === 'failed' ? 'error' : t.status === 'done' ? 'success' : 'default'"
            :height="4"
          />
          <div class="line2">
            <span>{{ formatBytes(t.transferredBytes) }} / {{ formatBytes(t.totalBytes) }}</span>
            <span v-if="t.status === 'transferring' && store.speeds[t.id]">{{ formatSpeed(store.speeds[t.id]) }}</span>
            <span v-if="t.error" class="error">{{ t.error }}</span>
          </div>
        </div>
        <n-button v-if="t.status === 'transferring' || t.status === 'queued'" size="tiny" quaternary @click="cancel(t.id)">
          取消
        </n-button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.panel {
  display: flex;
  flex-direction: column;
  height: 100%;
}
.panel-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 6px 12px;
  font-size: 12px;
  border-bottom: 1px solid var(--border);
}
.header-actions {
  display: flex;
  gap: 4px;
}
.panel-body {
  flex: 1;
  overflow-y: auto;
  padding: 6px 12px;
}
.empty {
  color: var(--text-faint);
  text-align: center;
  margin-top: 40px;
  font-size: 12px;
}
.row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 6px 4px;
  border-bottom: 1px solid var(--bg-hover);
}
.dir {
  width: 22px;
  height: 22px;
  border-radius: 4px;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 13px;
  flex-shrink: 0;
}
.dir.upload {
  background: rgba(24, 160, 88, 0.15);
  color: var(--primary);
}
.dir.download {
  background: rgba(32, 128, 240, 0.15);
  color: #2080f0;
}
.mid {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.line1 {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
}
.name {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 40%;
}
.server {
  color: var(--text-faint);
  font-size: 11px;
}
.status {
  margin-left: auto;
  font-size: 11px;
}
.status.done {
  color: var(--primary);
}
.status.failed {
  color: var(--danger);
}
.status.canceled {
  color: #f0a020;
}
.line2 {
  display: flex;
  gap: 12px;
  font-size: 11px;
  color: var(--text-dim);
}
.error {
  color: var(--danger);
}
</style>
