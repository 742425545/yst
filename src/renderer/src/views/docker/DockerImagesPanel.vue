<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { NButton, NIcon, NInput, NModal, useMessage } from 'naive-ui'
import { RefreshOutline, SearchOutline } from '@vicons/ionicons5'
import type { DockerImage } from '@shared/types'
import { formatBytes, formatTime, timeAgo, onAppEvent } from '../../utils'

const props = defineProps<{ serverId: string }>()
const message = useMessage()

const images = ref<DockerImage[]>([])
const loading = ref(false)
const error = ref('')
const keyword = ref('')

/** 拉取弹窗 */
const pullShow = ref(false)
const pullRef = ref('')
const pullLines = ref<string[]>([])
const pullDone = ref(false)
/** 当前拉取 key（docker:pull 事件过滤用） */
let pullKey = ''

/** 删除确认 */
const delTarget = ref<DockerImage | null>(null)
const delBusy = ref(false)

/** 清理确认 */
const pruneShow = ref(false)
const pruneBusy = ref(false)

const filtered = computed(() => {
  const k = keyword.value.trim().toLowerCase()
  if (!k) return images.value
  return images.value.filter(
    (i) => i.repository.toLowerCase().includes(k) || i.tag.toLowerCase().includes(k)
  )
})

/** 悬空镜像统计 */
const dangling = computed(() => images.value.filter((i) => i.repository === '<none>'))
const totalSize = computed(() => images.value.reduce((s, i) => s + i.sizeBytes, 0))

async function refresh(showLoading: boolean): Promise<void> {
  if (showLoading) loading.value = true
  try {
    images.value = await window.api.dockerImages({ id: props.serverId })
    error.value = ''
  } catch (e) {
    error.value = String(e)
  } finally {
    loading.value = false
  }
}

/** 打开拉取弹窗（可预填镜像名） */
function openPull(prefill?: string): void {
  pullRef.value = prefill ?? ''
  pullLines.value = []
  pullDone.value = false
  pullShow.value = true
}

/** 开始拉取（进度走 docker:pull 事件流） */
async function startPull(): Promise<void> {
  const ref = pullRef.value.trim()
  if (!ref || !/^[a-zA-Z0-9][a-zA-Z0-9:@._/\-]*$/.test(ref)) {
    message.warning('镜像名格式不正确（如 nginx:1.25）')
    return
  }
  pullKey = `${props.serverId}:${ref}`
  pullLines.value = []
  pullDone.value = false
  try {
    await window.api.dockerImageAction({ serverId: props.serverId, ref, action: 'pull' })
  } catch (e) {
    message.error(String(e))
  }
}

/** 删除镜像（未引用才可点）；悬空镜像没有 <none>:<none> 这种可用的引用，按镜像 ID 删 */
async function doRemove(): Promise<void> {
  const img = delTarget.value
  if (!img) return
  delBusy.value = true
  const ref = img.repository === '<none>' ? img.id : `${img.repository}:${img.tag}`
  try {
    const r = await window.api.dockerImageAction({
      serverId: props.serverId,
      ref,
      action: 'remove'
    })
    if (r.ok) {
      message.success(`已删除 ${img.repository === '<none>' ? img.id.slice(0, 12) : ref}`)
      delTarget.value = null
      await refresh(false)
    } else {
      message.error(r.error || '删除失败')
    }
  } finally {
    delBusy.value = false
  }
}

/** 清理悬空镜像 */
async function doPrune(): Promise<void> {
  pruneBusy.value = true
  try {
    const r = await window.api.dockerPrune({ serverId: props.serverId, target: 'images' })
    if (r.ok) {
      message.success(`已清理悬空镜像${r.reclaimedText ? `，释放 ${r.reclaimedText}` : ''}`)
      pruneShow.value = false
      await refresh(false)
    } else {
      message.error(r.error || '清理失败')
    }
  } finally {
    pruneBusy.value = false
  }
}

/** 事件退订集合（面板随子页切换反复挂载，必须退订） */
const unsubs: Array<() => void> = []

onMounted(() => {
  void refresh(true)
  unsubs.push(
    onAppEvent('docker:pull', (e) => {
      if (e.key !== pullKey) return
      pullLines.value.push(e.line)
      if (pullLines.value.length > 200) pullLines.value.splice(0, pullLines.value.length - 200)
    }),
    onAppEvent('docker:pull-end', (e) => {
      if (e.key !== pullKey) return
      pullDone.value = true
      if (!e.ok) message.error('镜像拉取失败（原因见上方输出）')
      void refresh(false)
    })
  )
})

onBeforeUnmount(() => {
  for (const u of unsubs) u()
  unsubs.length = 0
})
</script>

<template>
  <div class="images-panel">
    <!-- 统计条 + 操作 -->
    <div class="stat-strip">
      <span>镜像 <b>{{ images.length }}</b> 个</span>
      <span>占用 <b>{{ formatBytes(totalSize) }}</b></span>
      <span v-if="dangling.length" class="warn-line">
        悬空镜像 <b>{{ dangling.length }}</b> 个（可释放 <b>{{ formatBytes(dangling.reduce((s, i) => s + i.sizeBytes, 0)) }}</b>）
      </span>
      <div class="spacer" />
      <n-button size="small" :loading="loading" @click="refresh(true)">
        <template #icon><n-icon><RefreshOutline /></n-icon></template>
        刷新
      </n-button>
      <n-button size="small" quaternary type="error" :disabled="!dangling.length" @click="pruneShow = true">
        清理悬空镜像
      </n-button>
      <n-button size="small" type="primary" @click="openPull()">拉取镜像</n-button>
    </div>

    <n-input v-model:value="keyword" size="small" placeholder="搜索镜像" clearable class="search">
      <template #prefix><n-icon :size="13"><SearchOutline /></n-icon></template>
    </n-input>

    <div v-if="error" class="err-tip">{{ error }}</div>
    <div v-else-if="!filtered.length" class="center-tip">没有镜像</div>

    <div v-else class="table-card">
      <table>
        <colgroup>
          <col style="width: 26%" /><col style="width: 10%" /><col style="width: 14%" />
          <col style="width: 10%" /><col style="width: 12%" /><col style="width: 28%" />
        </colgroup>
        <thead>
          <tr>
            <th>镜像</th><th>大小</th><th>ID</th><th>引用</th><th>创建时间</th><th>操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="img in filtered" :key="`${img.id}-${img.repository}:${img.tag}`" :class="{ dangling: img.repository === '<none>' }">
            <td>
              <span class="mono ellipsis" :title="`${img.repository}:${img.tag}`">
                {{ img.repository === '<none>' ? '<none>' : `${img.repository}:${img.tag}` }}
              </span>
            </td>
            <td class="dim">{{ formatBytes(img.sizeBytes) }}</td>
            <td class="mono dim">{{ img.id.slice(0, 12) }}</td>
            <td>
              <span v-if="img.inUse" class="in-use">使用中</span>
              <span v-else class="dim">—</span>
            </td>
            <td class="dim time-cell mono" :title="img.createdAt ? `${formatTime(img.createdAt)}（${timeAgo(img.createdAt)}）` : ''">{{ img.createdAt ? formatTime(img.createdAt) : '—' }}</td>
            <td>
              <div class="op-group">
                <button
                  v-if="img.repository !== '<none>'"
                  class="op"
                  @click="openPull(`${img.repository}:${img.tag}`)"
                >
                  更新
                </button>
                <button
                  class="op warn"
                  :disabled="img.inUse"
                  :title="img.inUse ? '有容器正在使用' : ''"
                  @click="delTarget = img"
                >
                  {{ img.repository === '<none>' ? '删除悬空镜像' : '删除' }}
                </button>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <!-- 拉取弹窗 -->
    <n-modal :show="pullShow" @update:show="(v: boolean) => !v && (pullShow = false)">
      <div class="pull-modal">
        <h3>拉取镜像</h3>
        <p class="dim-tip">从镜像仓库拉取到该服务器；同名 tag 会更新为最新版本。</p>
        <div class="input-row">
          <input
            v-model="pullRef"
            class="mono"
            placeholder="镜像名:tag（如 nginx:1.26）"
            :disabled="!pullDone && pullLines.length > 0"
            @keydown.enter="startPull"
          />
          <n-button type="primary" size="small" :disabled="!pullDone && pullLines.length > 0" @click="startPull">拉取</n-button>
        </div>
        <div v-if="pullLines.length" class="pull-out mono">
          <div v-for="(l, i) in pullLines" :key="i">{{ l }}</div>
          <div v-if="!pullDone" class="pulling">⏳ 拉取中…</div>
          <div v-else class="pull-ok">✓ 拉取结束（列表已刷新）</div>
        </div>
        <div class="modal-foot">
          <n-button size="small" @click="pullShow = false">关闭</n-button>
        </div>
      </div>
    </n-modal>

    <!-- 删除确认 -->
    <n-modal :show="delTarget !== null" @update:show="(v: boolean) => !v && (delTarget = null)">
      <div class="mini-modal">
        <h3>删除镜像</h3>
        <p>
          即将删除 <code class="mono">{{ delTarget ? (delTarget.repository === '<none>' ? delTarget.id.slice(0, 12) + '（悬空镜像）' : `${delTarget.repository}:${delTarget.tag}`) : '' }}</code>
          （{{ delTarget ? formatBytes(delTarget.sizeBytes) : '' }}），该操作不可恢复。
        </p>
        <div class="modal-foot">
          <n-button size="small" @click="delTarget = null">取消</n-button>
          <n-button size="small" type="error" :loading="delBusy" @click="doRemove">确认删除</n-button>
        </div>
      </div>
    </n-modal>

    <!-- 清理确认 -->
    <n-modal :show="pruneShow" @update:show="(v: boolean) => !v && (pruneShow = false)">
      <div class="mini-modal">
        <h3>清理悬空镜像</h3>
        <p>
          将删除 <b>{{ dangling.length }}</b> 个悬空镜像（&lt;none&gt;，多为重复构建残留），释放
          <b>{{ formatBytes(dangling.reduce((s, i) => s + i.sizeBytes, 0)) }}</b>
          磁盘空间。有容器引用的镜像不受影响。
        </p>
        <div class="modal-foot">
          <n-button size="small" @click="pruneShow = false">取消</n-button>
          <n-button size="small" type="primary" :loading="pruneBusy" @click="doPrune">清理</n-button>
        </div>
      </div>
    </n-modal>
  </div>
</template>

<style scoped>
.images-panel {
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
/* 创建时间：不换行完整显示（列宽已覆盖最长文案），悬停看绝对时间 */
.time-cell {
  white-space: nowrap;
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
.in-use {
  color: var(--primary-bright);
  font-size: 12px;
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
.pull-modal,
.mini-modal {
  width: 480px;
  background: var(--bg-panel);
  border-radius: 8px;
  padding: 20px 22px;
}
.pull-modal h3,
.mini-modal h3 {
  font-size: 15px;
  font-weight: 600;
  margin-bottom: 10px;
}
.dim-tip {
  color: var(--text-dim);
  font-size: 12.5px;
}
.input-row {
  display: flex;
  gap: 8px;
  margin-top: 12px;
}
.input-row input {
  flex: 1;
  padding: 7px 10px;
  border: 1px solid var(--border);
  border-radius: 6px;
  font-size: 12.5px;
  outline: none;
  background: var(--bg);
  color: var(--text);
}
.input-row input:focus {
  border-color: var(--primary);
}
.pull-out {
  margin-top: 12px;
  max-height: 220px;
  overflow-y: auto;
  background: #1c1d20;
  border-radius: 6px;
  padding: 10px 12px;
  color: #cfd3d8;
  font-size: 12px;
  line-height: 1.7;
}
.pulling {
  color: #e0a84e;
}
.pull-ok {
  color: #36ad6a;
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
