<script setup lang="ts">
import { computed, reactive } from 'vue'
import { storeToRefs } from 'pinia'
import { NButton, NCheckbox, NInput, NInputNumber, NSelect, useDialog, useMessage } from 'naive-ui'
import type { BatchServerState } from '@shared/types'
import { useAppStore } from '../../stores/app'
import { useBatchStore } from '../../stores/batch'

const appStore = useAppStore()
const batchStore = useBatchStore()
const message = useMessage()
const dialog = useDialog()

// 批量状态放 Pinia：切标签/组件重建不丢进度，事件由 MainLayout 统一订阅
const selected = batchStore.selected
const { command, timeoutSec, runId, states, running, summary } = storeToRefs(batchStore)

/** 按分组的可勾选服务器树 */
interface GroupNode {
  key: string
  name: string
  ids: string[]
  checked: boolean
}
const groupNodes = computed<GroupNode[]>(() => {
  const nodes: GroupNode[] = []
  for (const g of appStore.groups) {
    const ids = appStore.servers.filter((s) => s.groupId === g.id).map((s) => s.id)
    if (!ids.length) continue
    nodes.push({ key: g.id, name: g.name, ids, checked: ids.every((id) => selected.has(id)) })
  }
  const ungrouped = appStore.servers.filter((s) => !s.groupId || !appStore.groups.some((g) => g.id === s.groupId))
  if (ungrouped.length) {
    const ids = ungrouped.map((s) => s.id)
    nodes.push({ key: '__none__', name: '未分组', ids, checked: ids.every((id) => selected.has(id)) })
  }
  return nodes
})

function toggleServer(id: string, v: boolean): void {
  if (v) selected.add(id)
  else selected.delete(id)
}

function toggleGroup(node: GroupNode, v: boolean): void {
  for (const id of node.ids) {
    if (v) selected.add(id)
    else selected.delete(id)
  }
}

/** 历史命令选项 */
const historyOptions = computed(() =>
  (appStore.data?.batchHistory ?? []).slice(0, 20).map((h) => ({
    label: h.command,
    value: h.command
  }))
)

/** 启动一轮批量（状态在 store，失败时提示并标记错误） */
function launch(serverIds: string[]): void {
  void batchStore.launch(serverIds).catch((e) => {
    message.error(`批量执行启动失败：${e instanceof Error ? e.message : String(e)}`)
  })
}

/** 执行入口：确认弹窗（列出命令与台数） */
function doRun(): void {
  const cmd = command.value.trim()
  if (!cmd) {
    message.warning('请输入要执行的命令')
    return
  }
  if (!selected.size) {
    message.warning('请至少勾选一台服务器')
    return
  }
  dialog.warning({
    title: '批量执行确认',
    content: `将在 ${selected.size} 台服务器上并行执行：\n${cmd}\n\nexec 模式无终端，交互式命令（sudo 输密码等）不支持。`,
    positiveText: '执行',
    negativeText: '取消',
    onPositiveClick: () => launch([...selected])
  })
}

/** 重跑失败项（沿用当前命令框内容） */
function rerunFailed(): void {
  if (!command.value.trim()) {
    message.warning('命令框为空，请先输入要重跑的命令')
    return
  }
  const failed = states.value.filter((s) => s.status === 'error' || s.status === 'timeout').map((s) => s.serverId)
  if (failed.length) launch(failed)
}

function cancelRun(): void {
  batchStore.cancel()
}

/** 展开输出的服务器（点行展开/收起） */
const expanded = reactive<Set<string>>(new Set())
function toggleExpand(id: string): void {
  if (expanded.has(id)) expanded.delete(id)
  else expanded.add(id)
}

const STATUS_TEXT: Record<BatchServerState['status'], string> = {
  pending: '排队',
  running: '运行中',
  success: '完成',
  error: '失败',
  timeout: '超时'
}
const STATUS_ICON: Record<BatchServerState['status'], string> = {
  pending: '⋯',
  running: '▶',
  success: '✓',
  error: '✗',
  timeout: '⏱'
}
</script>

<template>
  <div class="batch-view">
    <!-- 左：目标选择 -->
    <aside class="batch-side">
      <div class="side-title">目标服务器（已选 {{ selected.size }}）</div>
      <div class="group-list">
        <div v-for="node in groupNodes" :key="node.key" class="group-node">
          <div class="group-row">
            <n-checkbox
              size="small"
              :checked="node.checked"
              :indeterminate="node.ids.some((i) => selected.has(i)) && !node.checked"
              @update:checked="(v: boolean) => toggleGroup(node, v)"
            >
              <b>{{ node.name }}</b>
            </n-checkbox>
          </div>
          <div class="srv-row" v-for="id in node.ids" :key="id">
            <n-checkbox size="small" :checked="selected.has(id)" @update:checked="(v: boolean) => toggleServer(id, v)">
              {{ appStore.serverName(id) }}
            </n-checkbox>
          </div>
        </div>
      </div>
    </aside>

    <!-- 右：命令 + 结果 -->
    <div class="batch-main">
      <div class="cmd-panel">
        <n-select
          v-if="historyOptions.length"
          size="small"
          :options="historyOptions"
          placeholder="最近命令…"
          filterable
          :on-update:value="(v: string) => (command = v)"
          style="width: 240px; margin-bottom: 6px"
        />
        <n-input
          v-model:value="command"
          type="textarea"
          size="small"
          :autosize="{ minRows: 2, maxRows: 5 }"
          placeholder="要执行的命令（多台并行，如 df -h / systemctl status nginx）"
        />
        <div class="cmd-actions">
          <span class="timeout-wrap">
            超时
            <n-input-number v-model:value="timeoutSec" size="tiny" :min="1" :max="600" style="width: 84px" />
            秒
          </span>
          <n-button v-if="!running" size="small" type="primary" @click="doRun">
            {{ states.length ? '再次执行' : '执行' }}
          </n-button>
          <n-button v-if="running" size="small" type="warning" @click="cancelRun">取消</n-button>
          <n-button
            v-if="states.length && !running && summary.error + summary.timeout > 0"
            size="small"
            @click="rerunFailed"
          >
            重跑失败项（{{ summary.error + summary.timeout }}）
          </n-button>
        </div>
        <div class="mode-hint">exec 模式无终端：交互式命令与 sudo 输密码不支持</div>
      </div>

      <!-- 结果列表 -->
      <div class="result-panel" v-if="states.length">
        <div class="result-summary">
          <span>共 {{ summary.total }} 台</span>
          <span class="ok">{{ summary.success }} 成功</span>
          <span v-if="summary.error" class="fail">{{ summary.error }} 失败</span>
          <span v-if="summary.timeout" class="fail">{{ summary.timeout }} 超时</span>
          <span v-if="summary.running" class="run">{{ summary.running }} 进行中</span>
        </div>
        <div class="result-list">
          <template v-for="st in states" :key="st.serverId">
            <div class="result-row" :class="st.status" @click="toggleExpand(st.serverId)">
              <span class="row-icon">{{ STATUS_ICON[st.status] }}</span>
              <span class="row-name">{{ appStore.serverName(st.serverId) }}</span>
              <span class="row-status">{{ STATUS_TEXT[st.status] }}</span>
              <span v-if="st.exitCode !== null" class="row-code">exit {{ st.exitCode }}</span>
              <span class="row-dur">{{ st.durationMs ? `${(st.durationMs / 1000).toFixed(1)}s` : '' }}</span>
            </div>
            <pre v-if="expanded.has(st.serverId)" class="row-output">{{ st.output || '（无输出）' }}</pre>
          </template>
        </div>
      </div>
      <div class="result-empty" v-else>
        <div class="empty-icon">🎛</div>
        <div>勾选左侧服务器，输入命令开始批量执行</div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.batch-view {
  display: flex;
  height: 100%;
  background: var(--bg);
}
.batch-side {
  width: 230px;
  flex-shrink: 0;
  border-right: 1px solid var(--border);
  background: var(--bg-panel);
  padding: 10px 8px;
  display: flex;
  flex-direction: column;
  overflow-y: auto;
}
.side-title {
  font-size: 12px;
  color: var(--text-faint);
  padding: 0 4px 8px;
}
.group-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.group-node {
  margin-bottom: 4px;
}
.group-row {
  padding: 3px 4px;
}
.srv-row {
  padding: 1px 20px;
}
.batch-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  padding: 12px 14px;
  gap: 12px;
  overflow-y: auto;
}
.cmd-actions {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 6px;
}
.timeout-wrap {
  font-size: 12px;
  color: var(--text-dim);
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.mode-hint {
  font-size: 11px;
  color: var(--text-faint);
  margin-top: 4px;
}
.result-summary {
  display: flex;
  gap: 12px;
  font-size: 12px;
  padding: 4px 0 8px;
  color: var(--text-dim);
}
.result-summary .ok {
  color: var(--primary);
}
.result-summary .fail {
  color: var(--danger);
}
.result-summary .run {
  color: var(--warn);
}
.result-list {
  border: 1px solid var(--border);
  border-radius: 6px;
  overflow: hidden;
}
.result-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 5px 10px;
  font-size: 12px;
  cursor: pointer;
  border-bottom: 1px solid var(--border);
}
.result-row:last-child {
  border-bottom: none;
}
.result-row:hover {
  background: var(--bg-hover);
}
.row-icon {
  width: 14px;
  text-align: center;
}
.result-row.success .row-icon {
  color: var(--primary);
}
.result-row.error .row-icon,
.result-row.timeout .row-icon {
  color: var(--danger);
}
.result-row.running .row-icon {
  color: var(--warn);
}
.row-name {
  flex: 1;
}
.row-status {
  color: var(--text-faint);
  width: 48px;
}
.row-code {
  color: var(--text-faint);
  font-family: Consolas, monospace;
}
.row-dur {
  color: var(--text-faint);
  width: 44px;
  text-align: right;
  font-variant-numeric: tabular-nums;
}
.row-output {
  margin: 0;
  padding: 8px 10px;
  background: #16181d;
  color: #d4d7dd;
  font-family: Consolas, 'Cascadia Mono', monospace;
  font-size: 12px;
  line-height: 1.5;
  max-height: 240px;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-all;
}
.result-empty {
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
