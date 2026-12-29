<script setup lang="ts">
import { h, reactive, ref, watch } from 'vue'
import {
  NButton,
  NCheckbox,
  NForm,
  NFormItem,
  NInput,
  NInputNumber,
  NModal,
  NRadioButton,
  NRadioGroup,
  NSelect,
  NSpace,
  NTabs,
  NTabPane,
  useDialog,
  useMessage
} from 'naive-ui'
import type { QuickCommand, TerminalThemeName } from '@shared/types'
import { qcParams } from '../../utils/quick-command'
import { useAppStore } from '../../stores/app'

const props = defineProps<{ show: boolean }>()
const emit = defineEmits<{ (e: 'update:show', v: boolean): void }>()

const appStore = useAppStore()
const message = useMessage()
const dialog = useDialog()
/** 是否有保存操作进行中（防重复点击） */
const saving = ref(false)

const form = reactive({
  uiTheme: 'dark' as 'dark' | 'light' | 'auto',
  fontFamily: '',
  fontSize: 14,
  terminalTheme: 'dark' as TerminalThemeName,
  cursorStyle: 'block' as 'block' | 'bar' | 'underline',
  copyOnSelect: false,
  downloadDir: '',
  transferConcurrency: 3,
  keepaliveInterval: 30,
  autoReconnect: true,
  restoreTabs: true,
  notifyOnDone: true,
  alertEnabled: true,
  alertCpuPercent: 90,
  alertMemPercent: 90,
  alertDiskPercent: 90,
  aiEnabled: false,
  aiBaseUrl: '',
  aiModel: '',
  aiSystemPrompt: ''
})

// ============ AI 助手配置 ============
const aiForm = reactive({
  enabled: false,
  baseUrl: '',
  model: '',
  systemPrompt: '',
  apiKey: ''
})
/** 是否已保存 API Key（渲染层只见布尔） */
const aiHasKey = ref(false)

/** 打开时从配置初始化 */
watch(
  () => props.show,
  (v) => {
    if (!v) return
    Object.assign(form, appStore.settings)
    qcDrafts.value = appStore.quickCommands.map((q) => ({ ...q }))
    // AI 配置独立表单（API Key 不经全局保存，走 aiSaveConfig 单独加密落盘）
    aiForm.enabled = appStore.settings.aiEnabled
    aiForm.baseUrl = appStore.settings.aiBaseUrl
    aiForm.model = appStore.settings.aiModel
    aiForm.systemPrompt = appStore.settings.aiSystemPrompt
    aiForm.apiKey = ''
    void refreshAiStatus()
  }
)

async function refreshAiStatus(): Promise<void> {
  try {
    aiHasKey.value = (await window.api.aiStatus()).hasKey
  } catch {
    aiHasKey.value = false
  }
}

/** 保存 AI 配置（含 API Key 加密存储） */
async function saveAiConfig(clearKey = false): Promise<void> {
  try {
    const r = await window.api.aiSaveConfig({
      enabled: aiForm.enabled,
      baseUrl: aiForm.baseUrl,
      model: aiForm.model,
      systemPrompt: aiForm.systemPrompt,
      plainApiKey: clearKey ? undefined : aiForm.apiKey || undefined,
      clearApiKey: clearKey
    })
    aiHasKey.value = r.hasKey
    aiForm.apiKey = ''
    // 同步最新设置到 store 和全局 form（避免之后点"保存设置"用旧值覆盖 AI 配置）
    appStore.data = await window.api.getConfig()
    form.aiEnabled = appStore.settings.aiEnabled
    form.aiBaseUrl = appStore.settings.aiBaseUrl
    form.aiModel = appStore.settings.aiModel
    form.aiSystemPrompt = appStore.settings.aiSystemPrompt
    message.success(clearKey ? '已清除 API Key' : 'AI 配置已保存')
  } catch (e) {
    message.error(`保存 AI 配置失败：${e instanceof Error ? e.message : String(e)}`)
  }
}

const qcDrafts = ref<QuickCommand[]>([])

/** 常用等宽字体下拉列表（未安装的字体自动回退到列表后项） */
const fontOptions = [
  { label: 'Cascadia Mono（Windows 11 推荐）', value: 'Cascadia Mono, Consolas, monospace' },
  { label: 'Consolas', value: 'Consolas, monospace' },
  { label: 'Courier New', value: 'Courier New, monospace' },
  { label: 'JetBrains Mono（需自行安装）', value: 'JetBrains Mono, Consolas, monospace' },
  { label: 'Fira Code（需自行安装，支持连字）', value: 'Fira Code, Consolas, monospace' },
  { label: '更纱黑体 Sarasa Mono SC（需自行安装，中文对齐最佳）', value: 'Sarasa Mono SC, Consolas, monospace' }
]

/** 用字体本身渲染下拉项，直观预览 */
const renderFontLabel = (option: { label?: string }): ReturnType<typeof h> => {
  const label = option.label ?? ''
  const opt = fontOptions.find((f) => f.label === label)
  return h('span', { style: { fontFamily: opt?.value ?? 'monospace' } }, label)
}

/** 终端主题选项（value 对应 THEMES 表） */
const themeOptions = [
  { label: 'Dark（默认）', value: 'dark' },
  { label: 'Solarized Dark', value: 'solarized-dark' },
  { label: 'Dracula', value: 'dracula' },
  { label: 'Nord', value: 'nord' },
  { label: 'One Dark', value: 'one-dark' }
]

const cursorOptions = [
  { label: '方块 ▉', value: 'block' },
  { label: '竖线 ▏', value: 'bar' },
  { label: '下划线 ▁', value: 'underline' }
]

async function pickDownloadDir(): Promise<void> {
  try {
    const dir = await window.api.openDirPicker({ title: '选择默认下载目录' })
    if (dir) form.downloadDir = dir
  } catch (e) {
    message.error(`选择目录失败：${String(e)}`)
  }
}

/** 快速命令草稿与已存数据是否有差异（用于底部统一保存/关闭前脏检查） */
function qcChanged(): boolean {
  const norm = (q: QuickCommand[]): string =>
    JSON.stringify(
      q
        .filter((x) => x.name.trim())
        .map((x) => ({
          id: x.id || '',
          name: x.name.trim(),
          command: x.command,
          steps: (x.steps ?? []).filter((s) => s.trim())
        }))
        .sort((a, b) => a.id.localeCompare(b.id))
    )
  return norm(qcDrafts.value) !== norm(appStore.quickCommands)
}

/** AI 表单与已存设置/Key 是否有差异 */
function aiChanged(): boolean {
  return (
    aiForm.enabled !== appStore.settings.aiEnabled ||
    aiForm.baseUrl.trim() !== appStore.settings.aiBaseUrl.trim() ||
    aiForm.model.trim() !== appStore.settings.aiModel.trim() ||
    aiForm.systemPrompt !== appStore.settings.aiSystemPrompt ||
    !!aiForm.apiKey
  )
}

/** 设置表单相对已存配置是否有改动 */
function formChanged(): boolean {
  for (const k of Object.keys(form) as Array<keyof typeof form>) {
    if (form[k] !== appStore.settings[k]) return true
  }
  return false
}

/** 保存全部设置（设置 + AI 配置 + 快速命令草稿，避免底部"保存设置"丢改动） */
async function save(): Promise<void> {
  if (saving.value) return
  saving.value = true
  try {
    // AI 先保存：它同时写入 settings 的 ai* 字段并处理 Key；表单里的 ai* 同步为 AI 配置值
    form.aiEnabled = aiForm.enabled
    form.aiBaseUrl = aiForm.baseUrl.trim()
    form.aiModel = aiForm.model.trim()
    form.aiSystemPrompt = aiForm.systemPrompt
    if (aiChanged()) {
      const r = await window.api.aiSaveConfig({
        enabled: aiForm.enabled,
        baseUrl: aiForm.baseUrl,
        model: aiForm.model,
        systemPrompt: aiForm.systemPrompt,
        plainApiKey: aiForm.apiKey || undefined
      })
      aiHasKey.value = r.hasKey
      aiForm.apiKey = ''
    }
    appStore.data = await window.api.saveSettings({ ...form })
    if (qcChanged()) await persistQc()
    appStore.data = await window.api.getConfig()
    message.success('设置已保存')
    emit('update:show', false)
  } catch (e) {
    message.error(`保存设置失败：${e instanceof Error ? e.message : String(e)}`)
  } finally {
    saving.value = false
  }
}

/** 有未保存修改时先确认再关闭 */
function requestClose(): void {
  if (!formChanged() && !aiChanged() && !qcChanged()) {
    emit('update:show', false)
    return
  }
  dialog.warning({
    title: '放弃修改？',
    content: '有尚未保存的修改，关闭后将丢失。',
    positiveText: '放弃修改',
    negativeText: '继续编辑',
    onPositiveClick: () => emit('update:show', false)
  })
}

/** 快速命令编辑 */
function addQc(): void {
  qcDrafts.value.push({ id: '', name: '', command: '' })
}

/** 切换为多步模式：把单命令挪进步骤1，再补一条空步骤 */
function qcToSteps(i: number): void {
  const qc = qcDrafts.value[i]
  qc.steps = [qc.command, '']
  qc.command = ''
}

/** 切回单命令模式：步骤1挪回 command，其余丢弃（当前都是空步骤才让切） */
function qcToSingle(i: number): void {
  const qc = qcDrafts.value[i]
  qc.command = (qc.steps ?? [''])[0] ?? ''
  qc.steps = undefined
}

/** 多步模式加一条空步骤（上限 10 条，防误触刷屏） */
function qcAddStep(qc: QuickCommand): void {
  if (!qc.steps) qc.steps = []
  if (qc.steps.length < 10) qc.steps.push('')
}

/** 编辑器内实时提示检测到的占位符名（与终端点击发送的判定共用一套规则） */
function qcParamHint(qc: QuickCommand): string {
  const params = qcParams(qc.steps?.length ? qc.steps : [qc.command])
  return params.join('、')
}

/** 落库快速命令草稿（不发提示，供「保存命令」和底部统一保存共用） */
async function persistQc(): Promise<void> {
  // 逐条保存（id 为空的补生成，并回写到草稿行：下方按 id 判断保留，不回写新增行会被当成被删的旧命令删掉）
  for (const qc of qcDrafts.value) {
    if (!qc.name.trim()) continue
    const id = qc.id || `q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    qc.id = id
    // 多步序列里未填的空行不落库（发送时也就不会发出多余的回车）
    const steps = qc.steps?.filter((s) => s.trim())
    appStore.data = await window.api.saveQuickCommand({
      id,
      name: qc.name,
      command: qc.command,
      steps: steps?.length ? steps : undefined
    })
  }
  // 删除被移除的
  const keepIds = new Set(qcDrafts.value.filter((q) => q.name.trim()).map((q) => q.id).filter(Boolean))
  for (const old of appStore.quickCommands) {
    if (!keepIds.has(old.id)) appStore.data = await window.api.deleteQuickCommand({ id: old.id })
  }
  qcDrafts.value = appStore.quickCommands.map((q) => ({ ...q }))
}

async function saveQc(): Promise<void> {
  try {
    await persistQc()
    message.success('快速命令已保存')
  } catch (e) {
    message.error(`保存快速命令失败：${e instanceof Error ? e.message : String(e)}`)
  }
}

// ============ 密钥生成 ============
const keygen = reactive({
  algorithm: 'ed25519' as 'ed25519' | 'rsa',
  rsaBits: 3072,
  passphrase: '',
  dir: '',
  result: ''
})
const generating = ref(false)

async function pickKeyDir(): Promise<void> {
  try {
    const dir = await window.api.openDirPicker({ title: '选择密钥保存目录' })
    if (dir) keygen.dir = dir
  } catch (e) {
    message.error(`选择目录失败：${String(e)}`)
  }
}

async function generateKey(): Promise<void> {
  if (!keygen.dir) {
    message.error('请先选择保存目录')
    return
  }
  generating.value = true
  keygen.result = ''
  try {
    const r = await window.api.generateKeypair({
      algorithm: keygen.algorithm,
      rsaBits: keygen.rsaBits,
      passphrase: keygen.passphrase,
      dir: keygen.dir
    })
    keygen.result = r.ok ? `已生成：${r.privateKeyPath}（.pub 为公钥）` : `失败：${r.error}`
  } catch (e) {
    keygen.result = `失败：${e instanceof Error ? e.message : String(e)}`
  } finally {
    generating.value = false
  }
}
</script>

<template>
  <n-modal
    :show="show"
    @update:show="(v: boolean) => (v ? emit('update:show', true) : requestClose())"
    preset="card"
    title="设置"
    style="width: 600px"
  >
    <n-tabs type="line" size="small" animated>
      <!-- 外观 -->
      <n-tab-pane name="appearance" tab="外观">
        <n-form label-placement="left" label-width="110" size="small">
          <n-form-item label="界面主题">
            <n-radio-group v-model:value="form.uiTheme">
              <n-radio-button value="dark">深色</n-radio-button>
              <n-radio-button value="light">浅色</n-radio-button>
              <n-radio-button value="auto">跟随系统</n-radio-button>
            </n-radio-group>
          </n-form-item>
          <n-form-item label="终端字体">
            <n-select v-model:value="form.fontFamily" :options="fontOptions" :render-label="renderFontLabel" />
          </n-form-item>
          <n-form-item label="终端字号">
            <n-input-number v-model:value="form.fontSize" :min="9" :max="28" style="width: 120px" />
          </n-form-item>
          <n-form-item label="终端配色">
            <n-select v-model:value="form.terminalTheme" :options="themeOptions" />
          </n-form-item>
          <n-form-item label="光标样式">
            <n-radio-group v-model:value="form.cursorStyle">
              <n-radio-button value="block">方块</n-radio-button>
              <n-radio-button value="bar">竖线</n-radio-button>
              <n-radio-button value="underline">下划线</n-radio-button>
            </n-radio-group>
          </n-form-item>
        </n-form>
      </n-tab-pane>

      <!-- 终端行为 -->
      <n-tab-pane name="terminal" tab="终端">
        <n-form label-placement="left" label-width="110" size="small">
          <n-form-item label="选中即复制">
            <n-checkbox v-model:checked="form.copyOnSelect">选中文本后自动复制到剪贴板</n-checkbox>
          </n-form-item>
          <n-form-item label="心跳间隔(秒)">
            <n-input-number v-model:value="form.keepaliveInterval" :min="0" :max="300" style="width: 120px" />
          </n-form-item>
          <n-form-item label="断线重连">
            <n-checkbox v-model:checked="form.autoReconnect">连接断开后自动重连并恢复会话</n-checkbox>
          </n-form-item>
          <n-form-item label="恢复会话">
            <n-checkbox v-model:checked="form.restoreTabs">启动时恢复上次打开的标签页</n-checkbox>
          </n-form-item>
        </n-form>
      </n-tab-pane>

      <!-- 传输 -->
      <n-tab-pane name="transfer" tab="传输">
        <n-form label-placement="left" label-width="110" size="small">
          <n-form-item label="下载目录">
            <n-space style="width: 100%">
              <n-input v-model:value="form.downloadDir" style="flex: 1" />
              <n-button @click="pickDownloadDir">浏览…</n-button>
            </n-space>
          </n-form-item>
          <n-form-item label="并行传输数">
            <n-input-number v-model:value="form.transferConcurrency" :min="1" :max="8" style="width: 120px" />
          </n-form-item>
          <n-form-item label="传输通知">
            <n-checkbox v-model:checked="form.notifyOnDone">上传/下载完成后发系统通知</n-checkbox>
          </n-form-item>
        </n-form>
      </n-tab-pane>

      <!-- 告警 -->
      <n-tab-pane name="alert" tab="告警">
        <n-form label-placement="left" label-width="110" size="small">
          <n-form-item label="资源告警">
            <n-checkbox v-model:checked="form.alertEnabled">连接中的服务器后台监控（每 60 秒），超过阈值弹系统通知</n-checkbox>
          </n-form-item>
          <n-form-item label="CPU 阈值 %">
            <n-input-number v-model:value="form.alertCpuPercent" :min="0" :max="100" style="width: 120px" />
            <span class="field-hint">0 = 不检查</span>
          </n-form-item>
          <n-form-item label="内存阈值 %">
            <n-input-number v-model:value="form.alertMemPercent" :min="0" :max="100" style="width: 120px" />
            <span class="field-hint">0 = 不检查</span>
          </n-form-item>
          <n-form-item label="磁盘阈值 %">
            <n-input-number v-model:value="form.alertDiskPercent" :min="0" :max="100" style="width: 120px" />
            <span class="field-hint">0 = 不检查，逐挂载点检查</span>
          </n-form-item>
          <div class="alert-hint">同一项持续超高只提醒一次，回落 5 个百分点以上再越线才会重新提醒；只为已连接的服务器采集，不会主动发起连接。</div>
        </n-form>
      </n-tab-pane>

      <!-- 工具 -->
      <n-tab-pane name="tools" tab="工具">
        <div class="tool-block">
          <div class="tool-title">快速命令</div>
          <div class="tool-desc">终端标签页底部的快捷按钮；命令里的 {占位符} 点击时弹窗填值，多步命令按顺序逐条发送</div>
          <div class="qc-list">
            <div v-for="(qc, i) in qcDrafts" :key="i" class="qc-item">
              <div class="qc-row">
                <n-input v-model:value="qc.name" size="tiny" placeholder="名称" style="width: 110px" />
                <template v-if="!qc.steps">
                  <n-input v-model:value="qc.command" size="tiny" placeholder="命令" style="flex: 1" />
                  <n-button size="tiny" quaternary title="切换为多步序列" @click="qcToSteps(i)">多步</n-button>
                </template>
                <template v-else>
                  <span class="qc-steps-badge">{{ qc.steps.length }} 步</span>
                  <n-button size="tiny" quaternary title="切回单命令（只保留步骤1）" @click="qcToSingle(i)">单命令</n-button>
                </template>
                <n-button size="tiny" quaternary type="error" @click="qcDrafts.splice(i, 1)">删</n-button>
              </div>
              <div v-if="qc.steps" class="qc-steps">
                <div v-for="(step, j) in qc.steps" :key="j" class="qc-row">
                  <span class="qc-step-no">{{ j + 1 }}</span>
                  <n-input v-model:value="qc.steps[j]" size="tiny" :placeholder="`步骤 ${j + 1}`" style="flex: 1" />
                  <n-button
                    size="tiny"
                    quaternary
                    type="error"
                    :disabled="qc.steps.length <= 1"
                    @click="qc.steps.splice(j, 1)"
                  >
                    删
                  </n-button>
                </div>
                <n-button size="tiny" dashed @click="qcAddStep(qc)">+ 添加步骤</n-button>
              </div>
              <div v-if="qcParamHint(qc)" class="qc-params">参数：{{ qcParamHint(qc) }}</div>
            </div>
            <div>
              <n-button size="tiny" dashed @click="addQc">+ 添加</n-button>
              <n-button size="tiny" style="margin-left: 8px" @click="saveQc">保存命令</n-button>
            </div>
          </div>
        </div>

        <div class="tool-block">
          <div class="tool-title">密钥生成</div>
          <div class="tool-desc">OpenSSH 格式，可在新建服务器时选择</div>
          <div class="keygen">
            <n-radio-group v-model:value="keygen.algorithm" size="small">
              <n-radio-button value="ed25519">Ed25519（推荐）</n-radio-button>
              <n-radio-button value="rsa">RSA</n-radio-button>
            </n-radio-group>
            <n-input-number
              v-if="keygen.algorithm === 'rsa'"
              v-model:value="keygen.rsaBits"
              :min="2048"
              :max="16384"
              :step="1024"
              size="small"
              style="width: 120px"
            />
            <n-input v-model:value="keygen.passphrase" size="small" type="password" placeholder="口令（可空）" style="width: 160px" />
            <n-button size="small" @click="pickKeyDir">目录…</n-button>
            <n-input v-model:value="keygen.dir" size="small" placeholder="保存目录" style="flex: 1; min-width: 120px" />
            <n-button size="small" type="primary" :loading="generating" @click="generateKey">生成</n-button>
          </div>
          <div v-if="keygen.result" class="keygen-result">{{ keygen.result }}</div>
        </div>
      </n-tab-pane>

      <!-- AI 助手 -->
      <n-tab-pane name="ai" tab="AI">
        <n-form label-placement="left" label-width="110" size="small">
          <n-form-item label="启用">
            <n-checkbox v-model:checked="aiForm.enabled">启用 AI 运维助手</n-checkbox>
          </n-form-item>
          <n-form-item label="端点地址">
            <n-input v-model:value="aiForm.baseUrl" placeholder="OpenAI 兼容端点，如 api.deepseek.com/v1" />
          </n-form-item>
          <n-form-item label="模型">
            <n-input v-model:value="aiForm.model" placeholder="如 deepseek-chat / gpt-4o-mini" />
          </n-form-item>
          <n-form-item label="API Key">
            <div class="ai-key-wrap">
              <n-input
                v-model:value="aiForm.apiKey"
                type="password"
                show-password-on="click"
                :placeholder="aiHasKey ? '已配置（留空保持不变）' : 'sk-...'"
              />
              <span class="ai-key-state" :class="{ ok: aiHasKey }">{{ aiHasKey ? '已配置 ✓' : '未配置' }}</span>
            </div>
          </n-form-item>
          <n-form-item label="系统提示词">
            <n-input
              v-model:value="aiForm.systemPrompt"
              type="textarea"
              :autosize="{ minRows: 3, maxRows: 6 }"
              placeholder="留空使用内置默认提示词"
            />
          </n-form-item>
          <n-form-item label=" ">
            <div class="ai-actions">
              <n-button size="small" type="primary" @click="saveAiConfig(false)">保存 AI 配置</n-button>
              <n-button v-if="aiHasKey" size="small" quaternary type="error" @click="saveAiConfig(true)">清除已存 Key</n-button>
              <span class="field-hint">Key 经系统 DPAPI 加密后本地保存，只由主进程读取</span>
            </div>
          </n-form-item>
        </n-form>
      </n-tab-pane>
    </n-tabs>

    <template #footer>
      <div class="footer-row">
        <span class="about-line">YSTerm · by Yangyao</span>
        <div style="display: flex; gap: 8px">
          <n-button size="small" @click="requestClose">取消</n-button>
          <n-button size="small" type="primary" :loading="saving" :disabled="saving" @click="save">保存设置</n-button>
        </div>
      </div>
    </template>
  </n-modal>
</template>

<style scoped>
/* 内容区固定高度：切换标签页时弹窗尺寸稳定不跳动，长列表（快速命令）在区域内滚动 */
:deep(.n-tab-pane) {
  height: 380px;
  overflow-y: auto;
}
.tool-block {
  margin-bottom: 18px;
}
.tool-block:last-child {
  margin-bottom: 0;
}
.tool-title {
  font-size: 13px;
  font-weight: 600;
}
.tool-desc {
  font-size: 11px;
  color: var(--text-faint);
  margin: 2px 0 8px;
}
.qc-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.qc-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 6px;
  border: 1px solid var(--border);
  border-radius: 4px;
}
.qc-row {
  display: flex;
  gap: 6px;
  align-items: center;
}
.qc-steps {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding-left: 12px;
}
.qc-steps-badge {
  font-size: 11px;
  color: var(--primary-bright);
  border: 1px solid var(--border);
  border-radius: 4px;
  padding: 1px 8px;
  white-space: nowrap;
}
.qc-step-no {
  width: 16px;
  font-size: 11px;
  color: var(--text-faint);
  text-align: right;
  flex-shrink: 0;
}
.qc-params {
  font-size: 11px;
  color: var(--text-faint);
}
.keygen {
  display: flex;
  gap: 6px;
  align-items: center;
  flex-wrap: wrap;
}
.footer-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.field-hint {
  margin-left: 10px;
  font-size: 11px;
  color: var(--text-faint);
}
.alert-hint {
  font-size: 11px;
  color: var(--text-faint);
  line-height: 1.6;
  padding-left: 110px;
}
.about-line {
  font-size: 11px;
  color: var(--text-faint);
}
.keygen-result {
  margin-top: 8px;
  font-size: 12px;
  color: var(--primary-bright);
  word-break: break-all;
}
.ai-key-wrap {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
}
.ai-key-state {
  font-size: 11px;
  color: var(--text-faint);
  white-space: nowrap;
}
.ai-key-state.ok {
  color: var(--primary);
}
.ai-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
</style>
