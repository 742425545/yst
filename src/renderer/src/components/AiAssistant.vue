<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import {
  NButton,
  NCheckbox,
  NDrawer,
  NDrawerContent,
  NInput,
  NRadioButton,
  NRadioGroup,
  useMessage
} from 'naive-ui'
import type { AiChatResultEvent, AiChatMode } from '@shared/types'
import { useAppStore } from '../stores/app'
import { useTabsStore } from '../stores/tabs'
import { activeTerminalSession } from '../stores/active-terminal'
import { terminalRegistry } from '../stores/terminals'
import { onAppEvent } from '../utils'
import { parseAiSegments } from '../utils/ai-format'

const props = defineProps<{ show: boolean }>()
const emit = defineEmits<{ (e: 'update:show', v: boolean): void; (e: 'open-settings'): void }>()

const appStore = useAppStore()
const tabsStore = useTabsStore()
const message = useMessage()

/** 是否已配置 API Key（渲染层只见布尔） */
const hasKey = ref(false)

/** 配置就绪检查（每次打开抽屉刷新状态） */
async function refreshStatus(): Promise<void> {
  try {
    hasKey.value = (await window.api.aiStatus()).hasKey
  } catch {
    hasKey.value = false
  }
}
watch(
  () => [props.show, appStore.data] as const,
  ([show]) => {
    if (show) void refreshStatus()
  },
  { immediate: true }
)

/** 配置状态文案（未就绪时给"去设置"入口） */
const configState = computed<{ ok: boolean; text: string }>(() => {
  const s = appStore.settings
  if (!s.aiEnabled) return { ok: false, text: 'AI 助手未启用' }
  if (!s.aiBaseUrl || !s.aiModel) return { ok: false, text: '未配置端点或模型' }
  if (!hasKey.value) return { ok: false, text: '未配置 API Key' }
  return { ok: true, text: `已就绪 · ${s.aiModel}` }
})

/** 模式：解释选中 / 生成命令 */
const mode = ref<AiChatMode>('explain')
const selection = ref('')
const question = ref('')
/** 是否附带目标服务器系统信息（uname -a） */
const includeOsInfo = ref(false)

/** 当前终端标签所属服务器（附带系统信息时采集目标） */
const activeServerId = computed(() => {
  const t = tabsStore.activeTab
  return t && t.tabType === 'terminal' ? t.serverId : ''
})

/** 取当前终端的选中文本 */
function pullSelection(): void {
  const sid = activeTerminalSession.value
  const term = sid ? terminalRegistry.get(sid)?.term : null
  const sel = term?.getSelection()?.trim()
  if (!sel) {
    message.warning('当前终端没有选中文本')
    return
  }
  selection.value = sel
}

/** 回答状态 */
const pending = ref(false)
const pendingId = ref('')
const answer = ref<{ ok: boolean; content: string; error?: string } | null>(null)

onAppEvent('ai:result', (e: AiChatResultEvent) => {
  if (e.requestId !== pendingId.value) return
  pending.value = false
  answer.value = { ok: e.ok, content: e.content, error: e.error }
})

/** 发送请求 */
function send(): void {
  if (!configState.value.ok) {
    message.warning(configState.value.text)
    return
  }
  if (mode.value === 'explain' && !selection.value.trim()) {
    message.warning('请输入要解释的内容（或从终端取选中）')
    return
  }
  if (mode.value === 'command' && !question.value.trim()) {
    message.warning('请描述要完成的需求')
    return
  }
  const requestId = `ai-${Date.now()}`
  pendingId.value = requestId
  pending.value = true
  answer.value = null
  void window.api
    .aiChat({
      requestId,
      mode: mode.value,
      selection: mode.value === 'explain' ? selection.value : undefined,
      question: mode.value === 'command' ? question.value : undefined,
      includeOsInfo: includeOsInfo.value && !!activeServerId.value,
      serverId: activeServerId.value || undefined
    })
    .catch((e) => {
      if (pendingId.value !== requestId) return
      pending.value = false
      answer.value = { ok: false, content: '', error: e instanceof Error ? e.message : String(e) }
    })
}

/** 回答分段 */
const segments = computed(() => (answer.value?.ok ? parseAiSegments(answer.value.content) : []))

function copy(text: string): void {
  void navigator.clipboard.writeText(text)
  message.success('已复制')
}

/** 插入终端：写入活跃窗格但不带回车——是否执行永远由用户决定 */
function insertToTerminal(code: string): void {
  const sid = activeTerminalSession.value
  if (!sid) {
    message.warning('当前没有活跃的终端窗格')
    return
  }
  void window.api.termWrite({ terminalId: sid, data: code })
  message.success('已插入终端（未执行，回车前可修改）')
}
</script>

<template>
  <n-drawer
    :show="show"
    :width="480"
    placement="right"
    @update:show="(v: boolean) => emit('update:show', v)"
  >
    <n-drawer-content title="AI 运维助手" closable>
      <!-- 配置状态 -->
      <div class="ai-status">
        <span class="dot" :class="{ ok: configState.ok }" />
        <span class="status-text" :class="{ ok: configState.ok }">{{ configState.text }}</span>
        <n-button v-if="!configState.ok" size="tiny" @click="emit('open-settings')">去设置</n-button>
      </div>

      <!-- 模式 -->
      <n-radio-group v-model:value="mode" size="small" style="margin-bottom: 8px">
        <n-radio-button value="explain">解释报错/选中</n-radio-button>
        <n-radio-button value="command">生成命令</n-radio-button>
      </n-radio-group>

      <!-- 输入区 -->
      <template v-if="mode === 'explain'">
        <div class="field-row">
          <span class="field-label">选中文本 / 报错</span>
          <n-button size="tiny" @click="pullSelection">取当前终端选中</n-button>
        </div>
        <n-input
          v-model:value="selection"
          type="textarea"
          size="small"
          :autosize="{ minRows: 4, maxRows: 8 }"
          placeholder="粘贴报错或命令，AI 解释原因并给出修复命令"
        />
      </template>
      <template v-else>
        <div class="field-row">
          <span class="field-label">用自然语言描述要做什么</span>
        </div>
        <n-input
          v-model:value="question"
          type="textarea"
          size="small"
          :autosize="{ minRows: 3, maxRows: 6 }"
          placeholder="如：查出占用 8080 端口的进程并杀掉"
        />
      </template>

      <div class="opts-row">
        <n-checkbox v-model:checked="includeOsInfo" size="small" :disabled="!activeServerId">
          附带服务器系统信息（uname -a）
        </n-checkbox>
        <n-button size="small" type="primary" :loading="pending" :disabled="pending" @click="send">
          发送
        </n-button>
      </div>

      <!-- 回答 -->
      <div class="answer-area">
        <div v-if="pending" class="answer-hint">思考中…</div>
        <div v-else-if="answer && !answer.ok" class="answer-error">{{ answer.error || '请求失败' }}</div>
        <template v-else-if="answer && answer.ok">
          <template v-for="(seg, i) in segments" :key="i">
            <div v-if="seg.type === 'text'" class="answer-text">{{ seg.content }}</div>
            <div v-else class="answer-code">
              <div class="code-head">
                <span class="code-lang">{{ seg.lang || 'code' }}</span>
                <n-button size="tiny" quaternary @click="copy(seg.content)">复制</n-button>
                <n-button
                  size="tiny"
                  quaternary
                  :disabled="!activeTerminalSession"
                  :title="activeTerminalSession ? '插入到当前终端（不自动执行）' : '当前没有活跃终端窗格'"
                  @click="insertToTerminal(seg.content)"
                >
                  插入终端
                </n-button>
              </div>
              <pre class="code-body">{{ seg.content }}</pre>
            </div>
          </template>
        </template>
        <div v-else class="answer-hint">
          选中终端报错点"取当前终端选中"再发送；AI 给出的命令只会插入终端，不会自动执行。
        </div>
      </div>
    </n-drawer-content>
  </n-drawer>
</template>

<style scoped>
.ai-status {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 8px;
  border: 1px solid var(--border);
  border-radius: 4px;
  margin-bottom: 10px;
  font-size: 12px;
}
.dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--text-faint);
  flex-shrink: 0;
}
.dot.ok {
  background: var(--primary);
}
.status-text {
  color: var(--text-dim);
  flex: 1;
}
.status-text.ok {
  color: var(--primary);
}
.field-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 4px;
}
.field-label {
  font-size: 12px;
  color: var(--text-dim);
}
.opts-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin: 8px 0 10px;
}
.answer-area {
  border-top: 1px solid var(--border);
  padding-top: 8px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.answer-hint {
  font-size: 12px;
  color: var(--text-faint);
  line-height: 1.6;
}
.answer-error {
  font-size: 12px;
  color: var(--danger);
  word-break: break-all;
}
.answer-text {
  font-size: 12.5px;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--text);
}
.answer-code {
  border: 1px solid var(--border);
  border-radius: 6px;
  overflow: hidden;
}
.code-head {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 2px 6px;
  background: var(--bg-panel);
  border-bottom: 1px solid var(--border);
}
.code-lang {
  font-size: 11px;
  color: var(--text-faint);
  margin-right: auto;
}
.code-body {
  margin: 0;
  padding: 8px 10px;
  background: #16181d;
  color: #d4d7dd;
  font-family: Consolas, 'Cascadia Mono', monospace;
  font-size: 12px;
  line-height: 1.5;
  overflow-x: auto;
  white-space: pre;
}
</style>
