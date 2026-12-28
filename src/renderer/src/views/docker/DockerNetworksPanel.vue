<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { NButton, NIcon, NModal, useMessage } from 'naive-ui'
import { RefreshOutline } from '@vicons/ionicons5'
import type { DockerNetworkInfo } from '@shared/types'

const props = defineProps<{ serverId: string }>()
const message = useMessage()

const networks = ref<DockerNetworkInfo[]>([])
const loading = ref(false)
const error = ref('')

/** 详情抽屉 */
const detailTarget = ref<DockerNetworkInfo | null>(null)
/** 删除确认 */
const delTarget = ref<DockerNetworkInfo | null>(null)
const delBusy = ref(false)

async function refresh(showLoading: boolean): Promise<void> {
  if (showLoading) loading.value = true
  try {
    networks.value = await window.api.dockerNetworks({ id: props.serverId })
    error.value = ''
  } catch (e) {
    error.value = String(e)
  } finally {
    loading.value = false
  }
}

async function doRemove(): Promise<void> {
  const n = delTarget.value
  if (!n) return
  delBusy.value = true
  try {
    const r = await window.api.dockerNetworkAction({ serverId: props.serverId, networkId: n.id, action: 'remove' })
    if (r.ok) {
      message.success(`已删除网络 ${n.name}`)
      delTarget.value = null
      await refresh(false)
    } else {
      message.error(r.error || '删除失败')
    }
  } finally {
    delBusy.value = false
  }
}

onMounted(() => void refresh(true))
</script>

<template>
  <div class="networks-panel">
    <div class="toolbar">
      <span class="tip">预设网络（bridge / host / none）不可删除</span>
      <div class="spacer" />
      <n-button size="small" :loading="loading" @click="refresh(true)">
        <template #icon><n-icon><RefreshOutline /></n-icon></template>
        刷新
      </n-button>
    </div>

    <div v-if="error" class="err-tip">{{ error }}</div>
    <div v-else-if="!networks.length" class="center-tip">没有网络</div>

    <div v-else class="table-card">
      <table>
        <colgroup>
          <col style="width: 24%" /><col style="width: 12%" /><col style="width: 18%" /><col style="width: 10%" /><col style="width: 36%" />
        </colgroup>
        <thead>
          <tr><th>网络</th><th>驱动</th><th>子网</th><th>容器数</th><th>操作</th></tr>
        </thead>
        <tbody>
          <tr v-for="n in networks" :key="n.id">
            <td><span class="mono ellipsis" :title="n.name">{{ n.name }}</span></td>
            <td class="dim">{{ n.driver }}</td>
            <td><span class="mono dim ellipsis">{{ n.subnet || '—' }}</span></td>
            <td class="dim">{{ n.containers.length }}</td>
            <td>
              <div class="op-group">
                <button class="op" @click="detailTarget = n">详情</button>
                <button
                  class="op warn"
                  :disabled="n.builtin || n.containers.length > 0"
                  :title="n.builtin ? '预设网络不可删' : n.containers.length ? '有容器接入，需先断开容器' : ''"
                  @click="delTarget = n"
                >
                  删除
                </button>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <!-- 网络详情抽屉 -->
    <div class="drawer-mask" v-if="detailTarget" @click="detailTarget = null" />
    <div class="drawer" v-if="detailTarget">
      <div class="drawer-head">
        <span class="lt mono">{{ detailTarget.name }}</span>
        <span class="ctag">{{ detailTarget.driver }}</span>
        <div class="spacer" />
        <button class="drawer-close" @click="detailTarget = null">✕ 关闭</button>
      </div>
      <div class="drawer-body">
        <div class="sec-title">基本信息</div>
        <div class="kv-grid">
          <div class="kv"><span class="k">网络 ID</span><span class="v">{{ detailTarget.id }}</span></div>
          <div class="kv"><span class="k">子网</span><span class="v">{{ detailTarget.subnet || '—' }}</span></div>
        </div>
        <div class="sec-title" style="margin-top: 14px">接入容器（{{ detailTarget.containers.length }}）</div>
        <div v-if="!detailTarget.containers.length" class="empty-tip">无</div>
        <div v-for="c in detailTarget.containers" :key="c.name" class="line-item mono">
          {{ c.name }}<span class="dim"> · {{ c.ip || '未分配' }}</span>
        </div>
      </div>
    </div>

    <!-- 删除确认 -->
    <n-modal :show="delTarget !== null" @update:show="(v: boolean) => !v && (delTarget = null)">
      <div class="mini-modal">
        <h3>删除网络</h3>
        <p>
          即将删除自定义网络 <code class="mono">{{ delTarget?.name }}</code>。
          <span v-if="delTarget?.containers.length">该网络仍有 {{ delTarget.containers.length }} 个容器接入，docker 会拒绝删除。</span>
          <span v-else>删除后不可恢复。</span>
        </p>
        <div class="modal-foot">
          <n-button size="small" @click="delTarget = null">取消</n-button>
          <n-button size="small" type="error" :loading="delBusy" @click="doRemove">确认删除</n-button>
        </div>
      </div>
    </n-modal>
  </div>
</template>

<style scoped>
.networks-panel {
  display: flex;
  flex-direction: column;
  gap: 10px;
  flex: 1;
  min-height: 0;
}
.toolbar {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-shrink: 0;
}
.tip {
  font-size: 11.5px;
  color: var(--text-faint);
}
.spacer {
  flex: 1;
}
.table-card {
  flex: 1;
  overflow: auto;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-panel);
}
table {
  width: 100%;
  table-layout: fixed;
  border-collapse: collapse;
}
th {
  text-align: left;
  font-weight: 500;
  font-size: 12px;
  color: var(--text-dim);
  background: #fafafc;
  padding: 8px 12px;
  border-bottom: 1px solid var(--border-light);
  position: sticky;
  top: 0;
  z-index: 1;
}
td {
  padding: 9px 12px;
  border-bottom: 1px solid var(--border-light);
  font-size: 12.5px;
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
.ellipsis {
  display: block;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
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
  white-space: nowrap;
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
.center-tip,
.err-tip {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text-faint);
  font-size: 13px;
}
.err-tip {
  color: var(--danger);
}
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
  width: min(480px, 70%);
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
  font-size: 13.5px;
  font-weight: 600;
}
.ctag {
  font-size: 11px;
  padding: 0 7px;
  border-radius: 3px;
  background: var(--bg-hover);
  color: var(--text-dim);
  border: 1px solid var(--border);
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
}
.kv .k {
  color: var(--text-dim);
  flex-shrink: 0;
  width: 66px;
}
.kv .v {
  font-family: Consolas, 'Cascadia Code', monospace;
  font-size: 12px;
  display: block;
  overflow: hidden;
}
.line-item {
  padding: 5px 10px;
  border: 1px solid var(--border-light);
  border-radius: 4px;
  margin-bottom: 4px;
}
.empty-tip {
  color: var(--text-faint);
  font-size: 12px;
}
.mini-modal {
  width: 400px;
  background: var(--bg-panel);
  border-radius: 8px;
  padding: 20px 22px;
}
.mini-modal h3 {
  font-size: 15px;
  font-weight: 600;
  margin-bottom: 10px;
}
.mini-modal p {
  color: var(--text-dim);
  font-size: 12.5px;
  line-height: 1.7;
}
.modal-foot {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 16px;
}
</style>
