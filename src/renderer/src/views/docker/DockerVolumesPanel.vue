<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { NButton, NIcon, NInput, NModal, useMessage } from 'naive-ui'
import { RefreshOutline, SearchOutline } from '@vicons/ionicons5'
import type { DockerVolume } from '@shared/types'

const props = defineProps<{ serverId: string }>()
const message = useMessage()

const volumes = ref<DockerVolume[]>([])
const loading = ref(false)
const error = ref('')
const keyword = ref('')

/** 删除确认 */
const delTarget = ref<DockerVolume | null>(null)
const delBusy = ref(false)
/** 卷名确认输入（数据丢失级别） */
const delInput = ref('')

/** 清理确认 */
const pruneShow = ref(false)
const pruneBusy = ref(false)
const pruneInput = ref('')

const filtered = computed(() => {
  const k = keyword.value.trim().toLowerCase()
  if (!k) return volumes.value
  return volumes.value.filter(
    (v) => v.name.toLowerCase().includes(k) || v.links.some((l) => l.toLowerCase().includes(k))
  )
})
const unused = computed(() => volumes.value.filter((v) => !v.links.length))
const delConfirmable = computed(() => delTarget.value !== null && delInput.value.trim() === delTarget.value.name)

async function refresh(showLoading: boolean): Promise<void> {
  if (showLoading) loading.value = true
  try {
    volumes.value = await window.api.dockerVolumes({ id: props.serverId })
    error.value = ''
  } catch (e) {
    error.value = String(e)
  } finally {
    loading.value = false
  }
}

function askRemove(v: DockerVolume): void {
  delTarget.value = v
  delInput.value = ''
}

async function doRemove(): Promise<void> {
  const v = delTarget.value
  if (!v) return
  delBusy.value = true
  try {
    const r = await window.api.dockerVolumeAction({ serverId: props.serverId, name: v.name, action: 'remove' })
    if (r.ok) {
      message.success(`已删除卷 ${v.name}`)
      delTarget.value = null
      await refresh(false)
    } else {
      message.error(r.error || '删除失败')
    }
  } finally {
    delBusy.value = false
  }
}

async function doPrune(): Promise<void> {
  pruneBusy.value = true
  try {
    const r = await window.api.dockerVolumeAction({ serverId: props.serverId, name: '', action: 'prune' })
    if (r.ok) {
      message.success('未使用卷已清理')
      pruneShow.value = false
      pruneInput.value = ''
      await refresh(false)
    } else {
      message.error(r.error || '清理失败')
    }
  } finally {
    pruneBusy.value = false
  }
}

onMounted(() => void refresh(true))
</script>

<template>
  <div class="volumes-panel">
    <div class="stat-strip">
      <span>卷 <b>{{ volumes.length }}</b> 个</span>
      <span v-if="unused.length" class="warn-line">未挂载 <b>{{ unused.length }}</b> 个</span>
      <div class="spacer" />
      <n-button size="small" :loading="loading" @click="refresh(true)">
        <template #icon><n-icon><RefreshOutline /></n-icon></template>
        刷新
      </n-button>
      <n-button size="small" quaternary type="error" :disabled="!unused.length" @click="pruneShow = true">
        清理未使用卷
      </n-button>
    </div>

    <n-input v-model:value="keyword" size="small" placeholder="搜索卷名 / 容器" clearable class="search">
      <template #prefix><n-icon :size="13"><SearchOutline /></n-icon></template>
    </n-input>

    <div v-if="error" class="err-tip">{{ error }}</div>
    <div v-else-if="!filtered.length" class="center-tip">没有卷</div>

    <div v-else class="table-card">
      <table>
        <colgroup>
          <col style="width: 26%" /><col style="width: 8%" /><col style="width: 28%" /><col style="width: 20%" /><col style="width: 18%" />
        </colgroup>
        <thead>
          <tr><th>卷名</th><th>驱动</th><th>挂载（容器 → 路径）</th><th>关联容器</th><th>操作</th></tr>
        </thead>
        <tbody>
          <tr v-for="v in filtered" :key="v.name" :class="{ dangling: !v.links.length }">
            <td><span class="mono ellipsis" :title="v.name">{{ v.name }}</span></td>
            <td class="dim">{{ v.driver }}</td>
            <td><span class="mono dim ellipsis" :title="v.mountpoint">{{ v.mountpoint }}</span></td>
            <td>
              <span v-if="v.links.length" class="mono ellipsis">{{ v.links.join('、') }}</span>
              <span v-else class="dim">未挂载</span>
            </td>
            <td>
              <button class="op warn" :disabled="!!v.links.length" :title="v.links.length ? '使用中' : ''" @click="askRemove(v)">
                删除
              </button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <!-- 删除确认（输入卷名） -->
    <n-modal :show="delTarget !== null" @update:show="(v: boolean) => !v && (delTarget = null)">
      <div class="mini-modal">
        <h3 style="color: var(--danger)">⚠ 删除卷</h3>
        <p>
          即将删除卷 <code class="mono">{{ delTarget?.name }}</code
          >，<b style="color: var(--danger)">卷内数据将永久丢失</b>，请确认其中没有需要保留的数据。
        </p>
        <input v-model="delInput" class="confirm-input mono" placeholder="输入卷名以确认删除" @keydown.enter="delConfirmable && doRemove()" />
        <div class="modal-foot">
          <n-button size="small" @click="delTarget = null">取消</n-button>
          <n-button size="small" type="error" :disabled="!delConfirmable" :loading="delBusy" @click="doRemove">确认删除</n-button>
        </div>
      </div>
    </n-modal>

    <!-- 清理确认 -->
    <n-modal :show="pruneShow" @update:show="(v: boolean) => !v && (pruneShow = false)">
      <div class="mini-modal">
        <h3 style="color: var(--danger)">⚠ 清理未使用卷</h3>
        <p>
          将删除 <b>{{ unused.length }}</b> 个未被任何容器挂载的卷，<b style="color: var(--danger)">卷内数据将永久丢失</b>。
        </p>
        <input v-model="pruneInput" class="confirm-input mono" placeholder="输入 PRUNE 以确认" @keydown.enter="pruneInput === 'PRUNE' && doPrune()" />
        <div class="modal-foot">
          <n-button size="small" @click="pruneShow = false">取消</n-button>
          <n-button size="small" type="error" :disabled="pruneInput !== 'PRUNE'" :loading="pruneBusy" @click="doPrune">确认清理</n-button>
        </div>
      </div>
    </n-modal>
  </div>
</template>

<style scoped>
.volumes-panel {
  display: flex;
  flex-direction: column;
  gap: 10px;
  flex: 1;
  min-height: 0;
}
.stat-strip {
  display: flex;
  align-items: center;
  gap: 18px;
  font-size: 12px;
  color: var(--text-dim);
  padding: 8px 14px;
  background: var(--bg-panel);
  border: 1px solid var(--border-light);
  border-radius: 6px;
  flex-shrink: 0;
}
.stat-strip b {
  color: var(--text);
}
.warn-line b {
  color: var(--warn);
}
.spacer {
  flex: 1;
}
.search {
  width: 200px;
  flex-shrink: 0;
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
tr.dangling td {
  background: color-mix(in srgb, var(--warn) 5%, var(--bg-panel));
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
.mini-modal {
  width: 440px;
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
.confirm-input {
  width: 100%;
  margin-top: 14px;
  padding: 7px 10px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg);
  color: var(--text);
  font-size: 12.5px;
  outline: none;
}
.confirm-input:focus {
  border-color: var(--danger);
}
.modal-foot {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 16px;
}
</style>
