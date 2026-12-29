<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { NButton, NIcon, NSpin } from 'naive-ui'
import { RefreshOutline } from '@vicons/ionicons5'
import type { DockerContainerDetail } from '@shared/types'
import { formatBytes, formatTime } from '../../utils'

const props = defineProps<{
  /** 目标容器 ID（空 = 关闭） */
  containerId: string
  /** 服务器配置 ID */
  serverId: string
}>()
const emit = defineEmits<{ (e: 'close'): void }>()

const detail = ref<DockerContainerDetail | null>(null)
const loading = ref(false)
const error = ref('')
/** 复制成功提示 */
const copied = ref(false)

/** 请求序号：快速切换容器时，迟到的旧响应不能覆盖新容器 */
let loadSeq = 0

async function load(): Promise<void> {
  if (!props.containerId) return
  const my = ++loadSeq
  loading.value = true
  error.value = ''
  // 换容器立即清空：否则加载期间显示的是上一个容器的名称/镜像/run 命令
  detail.value = null
  try {
    const d = await window.api.dockerInspect({ serverId: props.serverId, containerId: props.containerId })
    if (my !== loadSeq) return
    detail.value = d
  } catch (e) {
    if (my !== loadSeq) return
    error.value = String(e)
    detail.value = null
  } finally {
    if (my === loadSeq) loading.value = false
  }
}

watch(
  () => props.containerId,
  (v) => {
    if (v) {
      void load()
    } else {
      loadSeq++ // 关闭后到达的响应一律丢弃
      detail.value = null
      error.value = ''
    }
  }
)

/** 复制还原的 docker run 命令 */
async function copyRun(): Promise<void> {
  if (!detail.value) return
  try {
    await navigator.clipboard.writeText(detail.value.runCommand)
    copied.value = true
    setTimeout(() => (copied.value = false), 1500)
  } catch {
    /* 剪贴板不可用时静默 */
  }
}

/** 创建时间（与列表一致的完整格式） */
const createdText = computed(() =>
  detail.value?.createdAt ? formatTime(detail.value.createdAt) : '—'
)
</script>

<template>
  <div class="drawer-mask" v-if="containerId" @click="emit('close')" />
  <div class="drawer" v-if="containerId">
    <div class="drawer-head">
      <span class="lt">{{ detail?.name ?? '容器详情' }}</span>
      <div class="spacer" />
      <n-button size="tiny" @click="copyRun">{{ copied ? '✓ 已复制' : '复制 run 命令' }}</n-button>
      <n-button size="tiny" :loading="loading" @click="load">
        <template #icon><n-icon><RefreshOutline /></n-icon></template>
        刷新
      </n-button>
      <button class="drawer-close" @click="emit('close')">✕ 关闭</button>
    </div>

    <div class="drawer-body">
      <n-spin :show="loading && !detail">
        <div v-if="error" class="err-tip">{{ error }}</div>
        <template v-else-if="detail">
          <div>
            <div class="sec-title">基本信息</div>
            <div class="kv-grid">
              <div class="kv"><span class="k">镜像</span><span class="v">{{ detail.image }}</span></div>
              <div class="kv"><span class="k">状态</span><span class="v">{{ detail.statusText || '—' }}</span></div>
              <div class="kv"><span class="k">创建于</span><span class="v">{{ createdText }}</span></div>
              <div class="kv"><span class="k">重启策略</span><span class="v">{{ detail.restartPolicy }}</span></div>
              <div class="kv"><span class="k">网络</span><span class="v">{{ detail.network || '—' }}</span></div>
              <div class="kv"><span class="k">容器 ID</span><span class="v" :title="detail.id">{{ detail.id.slice(0, 24) }}…</span></div>
            </div>
          </div>

          <div>
            <div class="sec-title">端口映射</div>
            <div v-if="!detail.ports.length" class="empty-tip">无</div>
            <div v-for="p in detail.ports" :key="p" class="line-item mono">{{ p }}</div>
          </div>

          <div>
            <div class="sec-title">挂载</div>
            <div v-if="!detail.mounts.length" class="empty-tip">无</div>
            <div v-for="(m, i) in detail.mounts" :key="i" class="line-item mono">{{ m }}</div>
          </div>

          <div>
            <div class="sec-title">环境变量</div>
            <div v-if="!detail.env.length" class="empty-tip">无</div>
            <div v-for="e in detail.env" :key="e" class="line-item mono">{{ e }}</div>
          </div>

          <div>
            <div class="sec-title">启动命令</div>
            <div class="line-item mono">{{ detail.command || '（镜像默认）' }}</div>
          </div>

          <div>
            <div class="sec-title">资源占用</div>
            <div class="kv-grid">
              <div class="kv"><span class="k">CPU</span><span class="v">{{ detail.cpuPercent !== undefined ? detail.cpuPercent.toFixed(1) + '%' : '—' }}</span></div>
              <div class="kv">
                <span class="k">内存</span>
                <span class="v">
                  {{ detail.memUsedBytes !== undefined ? formatBytes(detail.memUsedBytes) : '—' }}
                  <span v-if="detail.memLimitBytes" class="dim"> / {{ formatBytes(detail.memLimitBytes) }}</span>
                </span>
              </div>
              <div class="kv"><span class="k">网络下行</span><span class="v">{{ detail.netRxBytes !== undefined ? formatBytes(detail.netRxBytes) : '—' }}</span></div>
              <div class="kv"><span class="k">网络上行</span><span class="v">{{ detail.netTxBytes !== undefined ? formatBytes(detail.netTxBytes) : '—' }}</span></div>
            </div>
          </div>

          <div>
            <div class="sec-title">还原的 docker run 命令</div>
            <div class="run-cmd mono" :title="'点击复制'" @click="copyRun">{{ detail.runCommand }}</div>
          </div>
        </template>
      </n-spin>
    </div>
  </div>
</template>

<style scoped>
.drawer-mask {
  position: absolute;
  inset: 0;
  background: rgba(0, 0, 0, 0.25);
  z-index: 10;
}
.drawer {
  position: absolute;
  top: 0;
  right: 0;
  width: min(620px, 72%);
  height: 100%;
  background: var(--bg-panel);
  z-index: 11;
  display: flex;
  flex-direction: column;
  box-shadow: -6px 0 24px rgba(0, 0, 0, 0.3);
  border-left: 1px solid var(--border);
}
.drawer-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--border-light);
  flex-shrink: 0;
}
.drawer-head .lt {
  font-size: 14px;
  font-weight: 600;
}
.spacer {
  flex: 1;
}
.drawer-close {
  border: 1px solid var(--border);
  background: var(--bg-panel);
  border-radius: 5px;
  font-size: 12px;
  padding: 4px 10px;
  cursor: pointer;
  color: var(--text-dim);
}
.drawer-close:hover {
  border-color: var(--danger);
  color: var(--danger);
}
.drawer-body {
  flex: 1;
  overflow-y: auto;
  padding: 14px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.sec-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-dim);
  margin-bottom: 8px;
}
.kv-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 6px 24px;
}
.kv {
  display: flex;
  gap: 10px;
  font-size: 12.5px;
  min-width: 0;
}
.kv .k {
  color: var(--text-dim);
  flex-shrink: 0;
  width: 66px;
}
.kv .v {
  font-family: Consolas, 'Cascadia Code', monospace;
  font-size: 12px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mono {
  font-family: Consolas, 'Cascadia Code', monospace;
  font-size: 12px;
}
.dim {
  color: var(--text-faint);
}
.line-item {
  padding: 5px 10px;
  border: 1px solid var(--border-light);
  border-radius: 4px;
  margin-bottom: 4px;
  color: var(--text);
  word-break: break-all;
  white-space: pre-wrap;
}
.empty-tip {
  color: var(--text-faint);
  font-size: 12px;
}
.run-cmd {
  background: var(--bg-hover);
  border: 1px solid var(--border);
  border-radius: 5px;
  padding: 10px 12px;
  word-break: break-all;
  white-space: pre-wrap;
  color: var(--text);
  cursor: pointer;
  line-height: 1.7;
}
.run-cmd:hover {
  border-color: var(--primary);
}
.err-tip {
  color: var(--danger);
  font-size: 12.5px;
  padding: 20px 0;
  text-align: center;
}
</style>
