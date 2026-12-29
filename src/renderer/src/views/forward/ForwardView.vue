<script setup lang="ts">
import { computed, h, onMounted, reactive, ref } from 'vue'
import {
  NButton,
  NCheckbox,
  NDataTable,
  NDropdown,
  NIcon,
  NInput,
  NInputNumber,
  NModal,
  NSelect,
  NSpace,
  NTag,
  useDialog,
  useMessage
} from 'naive-ui'
import { AddOutline, SearchOutline } from '@vicons/ionicons5'
import type { DataTableColumns } from 'naive-ui'
import type { ForwardRule, TabInfo } from '@shared/types'
import { useAppStore } from '../../stores/app'

defineProps<{ tab: TabInfo }>()

const appStore = useAppStore()
const message = useMessage()
const dialog = useDialog()

/** 编辑弹窗状态（rule.id 为空 = 新建） */
type ShowState = ForwardRule | null
const editing = ref<ShowState>(null)

/** 弹窗内实时路径预览（配置时就能看到流量走向，避免填完才发现方向反了） */
const pathPreview = computed(() => {
  const e = editing.value
  if (!e) return []
  const listen = `${e.listenHost || '*'}:${e.listenPort || '?'}`
  const target = `${e.targetHost || '?'}:${e.targetPort || '?'}`
  return e.forwardType === 'local'
    ? [
        { label: '本机端口', value: listen, kind: 'local' },
        { label: '经 SSH 服务器', value: appStore.serverName(e.serverId) || '未选', kind: 'server' },
        { label: '远端目标', value: target, kind: 'remote' }
      ]
    : [
        { label: '服务器端口', value: listen, kind: 'remote' },
        { label: '经 SSH 隧道', value: appStore.serverName(e.serverId) || '未选', kind: 'server' },
        { label: '本机服务', value: target, kind: 'local' }
      ]
})

const serverOptions = computed(() => appStore.servers.map((s) => ({ label: s.name, value: s.id })))

/** 列表搜索（服务器名 / 监听端口 / 目标端口） */
const keyword = ref('')
const filteredForwards = computed(() => {
  const k = keyword.value.trim().toLowerCase()
  if (!k) return appStore.forwards
  return appStore.forwards.filter((r) =>
    appStore.serverName(r.serverId).toLowerCase().includes(k) ||
    String(r.listenPort).includes(k) ||
    r.targetHost.toLowerCase().includes(k) ||
    String(r.targetPort).includes(k)
  )
})

/** 类型文案统一用「出站/入站」（与新建入口一致，不再用"本地/远程"造成两套说法） */
function typeText(t: string): string {
  return t === 'local' ? '出站' : '入站'
}

/** 运行状态标签（简短状态+连接数；错误详情放 title 悬停，防长错误串撑破列宽） */
function statusTag(ruleId: string): ReturnType<typeof h> {
  const rt = appStore.forwardRuntime[ruleId]
  const status = rt?.status ?? 'stopped'
  const map: Record<string, { type: 'success' | 'error' | 'default'; text: string }> = {
    running: { type: 'success', text: '运行中' },
    error: { type: 'error', text: '错误' },
    stopped: { type: 'default', text: '已停止' }
  }
  const s = map[status] ?? map.stopped
  // 错误详情放 title（悬停看全文），tag 内只显示简短状态+连接数，防长错误串撑破列宽
  const conn = rt?.connectionCount ? ` (${rt.connectionCount})` : ''
  return h(
    NTag,
    { type: s.type, size: 'small', bordered: false, class: 'status-tag', title: rt?.error || '' },
    { default: () => s.text + conn }
  )
}

const columns = computed<DataTableColumns<ForwardRule>>(() => [
  { title: '服务器', key: 'serverId', width: 140, render: (r) => appStore.serverName(r.serverId) },
  {
    title: '类型',
    key: 'forwardType',
    width: 80,
    render: (r) =>
      h(NTag, { type: r.forwardType === 'local' ? 'success' : 'info', size: 'small', bordered: false }, { default: () => typeText(r.forwardType) })
  },
  {
    title: '监听（入口）',
    key: 'listen',
    render: (r) => `${r.forwardType === 'local' ? '本机 ' : '服务器 '}${r.listenHost || '*'}:${r.listenPort}`
  },
  {
    title: '目标（出口）',
    key: 'target',
    render: (r) => `${r.forwardType === 'local' ? '远端 ' : '本机 '}${r.targetHost}:${r.targetPort}`
  },
  {
    title: '自动启动',
    key: 'autoStart',
    width: 90,
    render: (r) => (r.autoStart ? '是' : '否')
  },
  { title: '状态', key: 'status', width: 140, render: (r) => statusTag(r.id) },
  {
    title: '操作',
    key: 'actions',
    width: 170,
    render: (r) => {
      const running = (appStore.forwardRuntime[r.id]?.status ?? 'stopped') === 'running'
      return h(NSpace, { size: 4 }, {
        default: () => [
          running
            ? h(NButton, { size: 'tiny', onClick: () => stop(r.id) }, { default: () => '停止' })
            : h(NButton, { size: 'tiny', type: 'primary', onClick: () => start(r.id) }, { default: () => '启动' }),
          h(NButton, { size: 'tiny', onClick: () => openEdit(r) }, { default: () => '编辑' }),
          h(NButton, { size: 'tiny', quaternary: true, type: 'error', onClick: () => remove(r) }, { default: () => '删除' })
        ]
      })
    }
  }
])

async function start(id: string): Promise<void> {
  try {
    await window.api.forwardStart({ id })
  } catch (e) {
    message.error(`启动失败：${String(e)}`)
  }
}

async function stop(id: string): Promise<void> {
  await window.api.forwardStop({ id })
}

/** 弹窗标题（新建/编辑共用） */
const modalTitle = computed(() => {
  const e = editing.value
  if (!e) return ''
  return `${e.id ? '编辑' : '新建'}隧道规则`
})

/** 表单默认值：出站（local） */
function localDefaults(): Pick<ForwardRule, 'serverId' | 'forwardType' | 'listenHost' | 'listenPort' | 'targetHost' | 'targetPort' | 'autoStart'> {
  return {
    serverId: appStore.servers[0]?.id ?? '',
    forwardType: 'local',
    listenHost: '127.0.0.1',
    listenPort: 16379,
    targetHost: '127.0.0.1',
    targetPort: 6379,
    autoStart: true
  }
}

/** 新建/编辑规则：弹窗内可切换方向，切换时同步换一套默认值 */
function openEdit(rule?: ForwardRule): void {
  editing.value = rule ? { ...rule } : { id: '', ...localDefaults() }
}

/** 切换方向：换该方向的默认端口/地址（字段含义随之切换）；已选服务器保留 */
function switchType(t: 'local' | 'remote'): void {
  const e = editing.value
  if (!e || e.id) return // 编辑已有规则不允许改方向
  // 只取方向相关的默认值，serverId 保持用户已选的那台（不随方向重置）
  const { serverId: _ignored, ...base } = localDefaults()
  Object.assign(
    e,
    base,
    t === 'local'
      ? {}
      : { forwardType: 'remote', listenHost: '0.0.0.0', listenPort: 18080, targetHost: '127.0.0.1', targetPort: 3000 }
  )
}

async function saveRule(): Promise<void> {
  const r = editing.value
  if (!r) return
  if (!r.serverId) {
    message.error('请选择服务器')
    return
  }
  const rule: ForwardRule = { ...r, id: r.id || `f-${Date.now()}` }
  appStore.data = await window.api.forwardSave({ rule })
  message.success('已保存')
  editing.value = null
}

function remove(r: ForwardRule): void {
  dialog.warning({
    title: '删除转发规则',
    content: `确定删除「${typeText(r.forwardType)} ${r.listenHost}:${r.listenPort} -> ${r.targetHost}:${r.targetPort}」？`,
    positiveText: '删除',
    negativeText: '取消',
    onPositiveClick: async () => {
      appStore.data = await window.api.forwardDelete({ id: r.id })
    }
  })
}

onMounted(() => {
  // 恢复运行状态（页面刷新/重开应用后规则可能仍在运行）
  void window.api.forwardListRuntime().then((list) => {
    for (const rt of list) appStore.applyForwardRuntime(rt)
  })
})
</script>

<template>
  <div class="forward-view">
    <!-- 工具栏：单行紧凑（标题+计数 / 搜索+新建） -->
    <div class="f-toolbar">
      <span class="title">端口转发 / SSH 隧道</span>
      <span class="counter">{{ appStore.forwards.length }} 条规则</span>
      <div class="spacer" />
      <n-input v-model:value="keyword" size="small" placeholder="搜索服务器 / 端口" clearable class="search">
        <template #prefix><n-icon :size="13"><SearchOutline /></n-icon></template>
      </n-input>
      <n-button size="small" type="primary" @click="openEdit()">
        <template #icon><n-icon><AddOutline /></n-icon></template>
        新建隧道
      </n-button>
    </div>

    <!-- 方向说明：仅空状态显示（有规则后是纯噪音，收进弹窗里讲） -->
    <div v-if="!appStore.forwards.length" class="direction-cards">
      <div class="dir-card out">
        <div class="dir-head"><span class="dir-dot" />出站 · 本机访问远端</div>
        <div class="dir-path">本机端口 <span class="arrow">→</span> SSH 服务器 <span class="arrow">→</span> 远端服务</div>
        <div class="dir-eg">例：连内网 Redis / MySQL</div>
      </div>
      <div class="dir-card in">
        <div class="dir-head"><span class="dir-dot" />入站 · 外部访问本机</div>
        <div class="dir-path">服务器端口 <span class="arrow">→</span> SSH 隧道 <span class="arrow">→</span> 本机服务</div>
        <div class="dir-eg">例：临时演示 / 接收回调</div>
      </div>
    </div>

    <div class="table-wrap">
      <n-data-table
        :columns="columns"
        :data="filteredForwards"
        size="small"
        :row-key="(r: ForwardRule) => r.id"
        flex-height
        class="table"
      >
        <template #empty>
          <div class="empty-tip">
            {{ appStore.forwards.length ? '没有符合搜索条件的规则' : '还没有隧道规则，点「新建隧道」添加一条' }}
          </div>
        </template>
      </n-data-table>
    </div>

    <n-modal :show="editing !== null" @update:show="(v: boolean) => !v && (editing = null)" preset="card" :title="modalTitle" style="width: 560px" class="tunnel-modal">
      <div v-if="editing" class="modal-body">
        <!-- 方向选择：两张大卡片 -->
        <div class="field-section">
          <div class="section-label">隧道方向</div>
          <div class="dir-choices">
            <button
              class="dir-choice out"
              :class="{ selected: editing.forwardType === 'local' }"
              :disabled="!!editing.id"
              @click="switchType('local')"
            >
              <span class="dc-title">出站</span>
              <span class="dc-sub">本机访问远端服务</span>
            </button>
            <button
              class="dir-choice in"
              :class="{ selected: editing.forwardType === 'remote' }"
              :disabled="!!editing.id"
              @click="switchType('remote')"
            >
              <span class="dc-title">入站</span>
              <span class="dc-sub">外部访问本机服务</span>
            </button>
          </div>
        </div>

        <!-- 实时路径预览（主视觉） -->
        <div class="path-preview">
          <template v-for="(node, i) in pathPreview" :key="node.label">
            <span v-if="i > 0" class="path-arrow">→</span>
            <div class="path-node" :class="node.kind">
              <span class="pn-label">{{ node.label }}</span>
              <span class="pn-value mono">{{ node.value }}</span>
            </div>
          </template>
        </div>

        <!-- 服务器选择：紧跟路径（它就是路径中间那跳），不再单独占 section -->
        <div class="field server-field">
          <label class="field-label">SSH 服务器</label>
          <n-select v-model:value="editing.serverId" :options="serverOptions" filterable placeholder="选择经由的 SSH 服务器" />
        </div>

        <!-- 端点配置（分隔线 + 强化标题，拉开与字段标签的层级） -->
        <div class="sect-divider" />
        <div class="field-section">
          <div class="section-label strong">端点配置</div>
          <div class="field">
            <label class="field-label">{{ editing.forwardType === 'local' ? '本机监听' : '服务器监听' }}</label>
            <div class="field-grid">
              <n-input v-model:value="editing.listenHost" placeholder="监听地址（0.0.0.0 = 全部）" />
              <n-input-number v-model:value="editing.listenPort" :min="1" :max="65535" placeholder="端口" />
            </div>
          </div>
          <div class="field">
            <label class="field-label">{{ editing.forwardType === 'local' ? '远端目标' : '本机目标' }}</label>
            <div class="field-grid">
              <n-input v-model:value="editing.targetHost" placeholder="目标地址" />
              <n-input-number v-model:value="editing.targetPort" :min="1" :max="65535" placeholder="端口" />
            </div>
          </div>
        </div>

        <div class="sect-divider" />
        <div class="opts-row">
          <label class="checkbox-row">
            <n-checkbox v-model:checked="editing.autoStart" />
            <span>服务器连接后自动启动隧道</span>
          </label>
          <span v-if="editing.id" class="locked-hint">方向已锁定，如需反向请另建规则</span>
        </div>
      </div>
      <template #footer>
        <div class="modal-foot">
          <n-button size="small" @click="editing = null">取消</n-button>
          <n-button size="small" type="primary" @click="saveRule">保存规则</n-button>
        </div>
      </template>
    </n-modal>
  </div>
</template>

<style scoped>
.forward-view {
  display: flex;
  flex-direction: column;
  gap: 12px;
  height: 100%;
  padding: 14px 16px;
  background: var(--bg);
  overflow: hidden;
}

/* ===== 工具栏（单行紧凑） ===== */
.f-toolbar {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-shrink: 0;
}
.title {
  font-size: 14px;
  font-weight: 600;
}
.counter {
  font-size: 11.5px;
  color: var(--text-faint);
  background: var(--bg-hover);
  border: 1px solid var(--border);
  border-radius: 999px;
  padding: 1px 10px;
}
.search {
  width: 220px;
}
.spacer {
  flex: 1;
}

/* ===== 方向速览卡片 ===== */
.direction-cards {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
  flex-shrink: 0;
}
.dir-card {
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 10px 14px;
  background: var(--bg-panel);
}
.dir-head {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 12.5px;
  font-weight: 600;
  margin-bottom: 6px;
}
.dir-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: currentColor;
}
.dir-card.out .dir-head {
  color: var(--primary-bright);
}
.dir-card.in .dir-head {
  color: var(--info, #2080f0);
}
.dir-path {
  font-size: 12px;
  color: var(--text);
}
.arrow {
  color: var(--text-faint);
  margin: 0 2px;
}
.dir-eg {
  font-size: 11px;
  color: var(--text-faint);
  margin-top: 5px;
}

/* ===== 表格 ===== */
.table-wrap {
  flex: 1;
  min-height: 0;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-panel);
  overflow: hidden;
  position: relative;
}
.table {
  height: 100%;
}
/* 状态标签限宽：长错误信息靠 title 悬停，不再撑破列压住操作按钮 */
:deep(.status-tag) {
  max-width: 96px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.empty-tip {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 13px;
  color: var(--text-faint);
  pointer-events: none;
}

/* ===== 弹窗：方向卡片 + 路径主视觉 + 分组字段 ===== */
.modal-body {
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.field-section {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
/* 分区标题：强于字段标签的层级（字号/字重/左侧色条） */
.section-label {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--text-dim);
  letter-spacing: 0.3px;
}
.section-label.strong {
  font-size: 12px;
  color: var(--text);
  display: flex;
  align-items: center;
  gap: 7px;
}
.section-label.strong::before {
  content: '';
  width: 3px;
  height: 12px;
  border-radius: 2px;
  background: var(--primary);
}
/* 区块分隔线：路径区 / 端点区 / 选项区 之间留呼吸 */
.sect-divider {
  height: 1px;
  background: var(--border-light);
  margin: 2px 0;
}
.server-field {
  margin-top: -4px;
}
.opts-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.dir-choices {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
}
.dir-choice {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 3px;
  padding: 11px 14px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--bg-panel);
  cursor: pointer;
  text-align: left;
  transition: border-color 0.15s, background 0.15s, box-shadow 0.15s;
  color: var(--text);
}
.dir-choice:hover:not(:disabled) {
  border-color: var(--primary);
}
.dir-choice .dc-title {
  font-size: 13px;
  font-weight: 600;
}
.dir-choice .dc-sub {
  font-size: 11px;
  color: var(--text-faint);
}
.dir-choice.out .dc-title {
  color: var(--primary-bright);
}
.dir-choice.in .dc-title {
  color: var(--info, #2080f0);
}
.dir-choice.out.selected {
  border-color: var(--primary);
  box-shadow: 0 0 0 1px var(--primary);
  background: color-mix(in srgb, var(--primary) 7%, var(--bg-panel));
}
.dir-choice.in.selected {
  border-color: var(--info, #2080f0);
  box-shadow: 0 0 0 1px var(--info, #2080f0);
  background: rgba(32, 128, 240, 0.05);
}
/* 选中角标 */
.dir-choice.selected::after {
  content: '✓';
  position: absolute;
  top: 10px;
  right: 11px;
  width: 15px;
  height: 15px;
  border-radius: 50%;
  color: #fff;
  font-size: 9px;
  line-height: 15px;
  text-align: center;
}
.dir-choice.out.selected::after {
  background: var(--primary);
}
.dir-choice.in.selected::after {
  background: var(--info, #2080f0);
}
.dir-choice:disabled {
  opacity: 0.65;
  cursor: not-allowed;
}
/* 堆叠字段：label 与输入左对齐同一栅格（消除右对齐参差） */
.field {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.field-label {
  font-size: 12px;
  font-weight: 500;
  color: var(--text-dim);
  line-height: 18px;
}
/* 端点：地址(弹性) + 端口(固定 120px)，两行严格对齐、视觉比例协调 */
.field-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 120px;
  gap: 12px;
}
.checkbox-row {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
  color: var(--text);
  cursor: pointer;
}

/* 实时路径预览（主视觉）：浅底 + 连接线节点，打开弹窗第一眼看到流量走向 */
.path-preview {
  display: flex;
  align-items: stretch;
  gap: 0;
  padding: 12px 14px;
  background: #fafbfc;
  border: 1px solid var(--border-light);
  border-radius: 8px;
  overflow-x: auto;
}
.path-node {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 8px 11px;
  background: var(--bg-panel);
  border: 1px solid var(--border);
  border-radius: 6px;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.03);
}
.path-node.local {
  border-top: 2px solid var(--primary);
}
.path-node.server {
  border-top: 2px solid var(--info, #2080f0);
}
.path-node.remote {
  border-top: 2px solid var(--warn);
}
.pn-label {
  font-size: 10.5px;
  font-weight: 600;
}
.path-node.local .pn-label {
  color: var(--primary-bright);
}
.path-node.server .pn-label {
  color: var(--info, #2080f0);
}
.path-node.remote .pn-label {
  color: var(--warn);
}
.pn-value {
  font-size: 11.5px;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.path-arrow {
  align-self: center;
  color: var(--text-faint);
  font-size: 13px;
  flex-shrink: 0;
  width: 26px;
  text-align: center;
}
.mono {
  font-family: Consolas, 'Cascadia Code', monospace;
}
.locked-hint {
  font-size: 11px;
  color: var(--text-faint);
}
.modal-foot {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
</style>
