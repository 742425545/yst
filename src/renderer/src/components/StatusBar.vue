<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useAppStore } from '../stores/app'
import { useDeployStore } from '../stores/deploy'
import { useTabsStore } from '../stores/tabs'
import { useTransfersStore } from '../stores/transfers'

const emit = defineEmits<{ (e: 'open-transfers'): void; (e: 'open-toolbox'): void; (e: 'open-ai'): void }>()

const appStore = useAppStore()
const transfersStore = useTransfersStore()
const deployStore = useDeployStore()
const tabsStore = useTabsStore()

/** 已连接/总数 */
const conn = computed(() => {
  const total = appStore.servers.length
  const connected = appStore.servers.filter((s) => appStore.connStatus[s.id] === 'connected').length
  return { total, connected }
})

/** 进行中的传输：任务数与整体进度（按字节汇总） */
const transfer = computed(() => {
  const active = transfersStore.tasks.filter((t) => t.status === 'transferring')
  const queued = transfersStore.tasks.filter((t) => t.status === 'queued').length
  const total = active.reduce((n, t) => n + t.totalBytes, 0)
  const done = active.reduce((n, t) => n + t.transferredBytes, 0)
  return {
    count: active.length + queued,
    activeCount: active.length,
    percent: total ? Math.min(100, (done / total) * 100) : 0
  }
})

/** 进行中的部署（同一时刻通常只有一两个） */
const deploy = computed(() => {
  for (const run of Object.values(deployStore.runs)) {
    if (run.status !== 'running') continue
    const profile = appStore.data?.deployProfiles.find((p) => p.id === run.profileId)
    const total = run.steps?.filter((s) => s.enabled).length ?? 0
    const started = run.events.filter((e) => e.kind === 'stepStart').length
    return { name: profile?.name ?? '部署', step: started, total }
  }
  return null
})

/** 点击部署状态：切到部署中心标签 */
function openDeploy(): void {
  const tab = tabsStore.tabs.find((t) => t.tabType === 'deploy')
  if (tab) tabsStore.activeId = tab.id
  else void tabsStore.open('', 'deploy')
}

/** 版本号（主进程 app.getVersion） */
const version = ref('')

onMounted(async () => {
  try {
    version.value = await window.api.getAppVersion()
  } catch {
    version.value = ''
  }
})
</script>

<template>
  <footer class="statusbar">
    <span class="st-item">
      <span class="led" :class="conn.connected ? 'g' : 'y'" />已连接 <b>{{ conn.connected }}</b>/{{ conn.total }}
    </span>
    <span class="st-sep" />
    <span class="st-item st-link" title="打开传输面板" @click="emit('open-transfers')">
      <template v-if="transfer.count">
        <span class="led g" />{{ transfer.activeCount ? `${transfer.activeCount} 个传输` : '排队中' }}
        <span class="st-bar"><i :style="{ width: `${transfer.percent}%` }" /></span>
        <span class="st-num">{{ Math.round(transfer.percent) }}%</span>
      </template>
      <template v-else>无传输任务</template>
    </span>
    <span class="st-sep" />
    <span v-if="deploy" class="st-item st-link" title="切到部署中心" @click="openDeploy">
      <span class="led y" />部署运行中 · {{ deploy.name }}
      <span v-if="deploy.total" class="st-num">{{ deploy.step }}/{{ deploy.total }} 步</span>
    </span>
    <span v-else class="st-item st-faint">无部署运行</span>
    <span class="st-sep" />
    <span class="st-item st-link" title="运维工具箱（时间戳/JSON/Cron/Diff 等）" @click="emit('open-toolbox')">
      🧰 工具箱
    </span>
    <span class="st-item st-link" title="AI 运维助手（解释报错 / 生成命令）" @click="emit('open-ai')">
      ✦ AI
    </span>
    <span class="st-spacer" />
    <span class="st-item st-faint">YSTerm{{ version ? ` v${version}` : '' }}</span>
  </footer>
</template>

<style scoped>
.statusbar {
  height: 24px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 0 12px;
  background: var(--bg-panel);
  border-top: 1px solid var(--border);
  font-size: 11.5px;
  color: var(--text-dim);
  user-select: none;
}
.st-item {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  white-space: nowrap;
}
.st-item b {
  font-weight: 600;
  color: var(--text);
}
.st-link {
  cursor: pointer;
}
.st-link:hover {
  color: var(--primary-bright);
}
.st-faint {
  color: var(--text-faint);
}
.led {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex-shrink: 0;
}
.led.g {
  background: var(--primary);
}
.led.y {
  background: var(--warn);
  animation: dot-pulse 1.4s ease infinite;
}
@keyframes dot-pulse {
  50% {
    opacity: 0.35;
  }
}
.st-sep {
  width: 1px;
  height: 11px;
  background: var(--border);
}
.st-spacer {
  flex: 1;
}
.st-bar {
  width: 54px;
  height: 3px;
  border-radius: 2px;
  background: var(--bg-active);
  overflow: hidden;
}
.st-bar > i {
  display: block;
  height: 100%;
  background: var(--primary);
  transition: width 0.3s;
}
.st-num {
  font-variant-numeric: tabular-nums;
  color: var(--text-faint);
}
</style>
