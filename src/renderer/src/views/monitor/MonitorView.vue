<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { NButton, NProgress, NSwitch, NTag } from 'naive-ui'
import type { MonitorSnapshot, TabInfo } from '@shared/types'
import { useAppStore } from '../../stores/app'
import { onAppEvent, formatBytes, formatUptime } from '../../utils'

const props = defineProps<{ tab: TabInfo }>()

const appStore = useAppStore()
const running = ref(false)
const INTERVAL = 5

/** 每服务器历史快照（切回标签保留曲线） */
const histories = new Map<string, MonitorSnapshot[]>()
const history = ref<MonitorSnapshot[]>([])

const latest = computed(() => history.value[history.value.length - 1] ?? null)

/** CPU 曲线点（60 个采样 = 5 分钟） */
function sparkPoints(pick: (s: MonitorSnapshot) => number): string {
  const list = history.value.slice(-60)
  const w = 200
  const h = 36
  return list
    .map((s, i) => {
      const x = (i / 59) * w
      const y = h - (Math.min(100, pick(s)) / 100) * h
      return `${x.toFixed(1)},${y.toFixed(1)}`
    })
    .join(' ')
}

/** 磁盘使用率 */
function diskPercent(used: number, total: number): number {
  if (!total) return 0
  return Math.min(100, (used / total) * 100)
}

function memPercent(): number {
  const s = latest.value
  if (!s || !s.memTotal) return 0
  return (s.memUsed / s.memTotal) * 100
}

async function toggle(v: boolean): Promise<void> {
  running.value = v
  await window.api.monitorToggle({ serverId: props.tab.serverId, enabled: v, intervalSec: INTERVAL })
}

/** 事件退订集合（每次挂载都会重新订阅，卸载必须退订，否则监听器随切标签次数累积） */
const unsubs: Array<() => void> = []

onMounted(() => {
  history.value = histories.get(props.tab.serverId) ?? []
  // 标签首次打开即开始采集（monitorToggle 幂等）
  void toggle(true)
  unsubs.push(
    onAppEvent('monitor:snapshot', (s) => {
      if (s.serverId !== props.tab.serverId) return
      history.value.push(s)
      if (history.value.length > 600) history.value.shift()
      histories.set(props.tab.serverId, [...history.value])
    })
  )
})

onBeforeUnmount(() => {
  for (const u of unsubs) u()
  unsubs.length = 0
  // 关闭视图即停止采集（monitor 标签每服务器唯一）
  void window.api.monitorToggle({ serverId: props.tab.serverId, enabled: false, intervalSec: INTERVAL })
  running.value = false
})
</script>

<template>
  <div class="monitor-view">
    <div class="m-toolbar">
      <span class="title">{{ appStore.serverName(props.tab.serverId) }} · 服务器监控</span>
      <div class="spacer" />
      <span class="interval">每 {{ INTERVAL }} 秒采集</span>
      <n-switch :value="running" @update:value="toggle">
        <template #checked>采集中</template>
        <template #unchecked>已停止</template>
      </n-switch>
    </div>

    <div v-if="latest" class="cards">
      <!-- CPU -->
      <div class="card">
        <div class="card-title">CPU 使用率</div>
        <div class="big">{{ latest.cpuPercent.toFixed(1) }}%</div>
        <svg viewBox="0 0 200 36" class="spark">
          <polyline :points="sparkPoints((s) => s.cpuPercent)" fill="none" stroke="var(--primary-bright)" stroke-width="1.5" />
        </svg>
        <div class="kv">
          <span>负载 1m / 5m / 15m</span>
          <span>{{ latest.load1.toFixed(2) }} / {{ latest.load5.toFixed(2) }} / {{ latest.load15.toFixed(2) }}</span>
        </div>
      </div>

      <!-- 内存 -->
      <div class="card">
        <div class="card-title">内存</div>
        <div class="big">{{ memPercent().toFixed(1) }}%</div>
        <n-progress type="line" :percentage="memPercent()" :show-indicator="false" />
        <div class="kv"><span>已用 / 总量</span><span>{{ formatBytes(latest.memUsed) }} / {{ formatBytes(latest.memTotal) }}</span></div>
        <div class="kv">
          <span>Swap</span>
          <span>{{ formatBytes(latest.swapUsed) }} / {{ formatBytes(latest.swapTotal) }}</span>
        </div>
      </div>

      <!-- 概览 -->
      <div class="card">
        <div class="card-title">运行概况</div>
        <div class="kv"><span>运行时长</span><span>{{ formatUptime(latest.uptimeSec) }}</span></div>
        <div class="card-title" style="margin-top: 12px">网卡速率</div>
        <div v-if="!latest.networks.length" class="kv"><span>-</span><span>等待第二次采样…</span></div>
        <div v-for="n in latest.networks" :key="n.name" class="kv">
          <span>{{ n.name }}</span>
          <span>↓{{ formatBytes(n.rxBytesPerSec) }}/s ↑{{ formatBytes(n.txBytesPerSec) }}/s</span>
        </div>
      </div>

      <!-- 磁盘 -->
      <div class="card wide">
        <div class="card-title">磁盘使用</div>
        <div v-for="d in latest.disks" :key="d.mount" class="disk-row">
          <span class="mount">{{ d.mount }}</span>
          <n-progress
            type="line"
            :percentage="diskPercent(d.used, d.total)"
            :show-indicator="false"
            style="flex: 1"
            :status="diskPercent(d.used, d.total) > 90 ? 'error' : 'default'"
          />
          <span class="disk-nums">{{ formatBytes(d.used) }} / {{ formatBytes(d.total) }}</span>
        </div>
      </div>
    </div>

    <div v-else class="waiting">
      <n-tag v-if="running" type="success" :bordered="false">正在采集…</n-tag>
      <n-button v-else size="small" type="primary" @click="toggle(true)">开始采集</n-button>
    </div>
  </div>
</template>

<style scoped>
.monitor-view {
  height: 100%;
  overflow-y: auto;
  background: var(--bg);
  padding: 0 0 20px;
}
.m-toolbar {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 14px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-panel);
  position: sticky;
  top: 0;
  z-index: 2;
}
.title {
  font-size: 13px;
}
.spacer {
  flex: 1;
}
.interval {
  font-size: 11px;
  color: var(--text-faint);
}
.cards {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
  gap: 12px;
  padding: 14px;
}
.card {
  background: var(--bg-panel);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.card.wide {
  grid-column: 1 / -1;
}
.card-title {
  font-size: 12px;
  color: var(--text-dim);
}
.big {
  font-size: 26px;
  font-weight: 600;
}
.spark {
  width: 100%;
  height: 36px;
}
.kv {
  display: flex;
  justify-content: space-between;
  font-size: 12px;
  color: var(--text-dim);
}
.disk-row {
  display: flex;
  align-items: center;
  gap: 12px;
}
.mount {
  width: 140px;
  font-size: 12px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.disk-nums {
  width: 180px;
  text-align: right;
  font-size: 12px;
  color: var(--text-dim);
}
.waiting {
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 80px 0;
}
</style>
