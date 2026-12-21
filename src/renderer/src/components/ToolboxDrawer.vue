<script setup lang="ts">
import { computed, reactive, ref } from 'vue'
import {
  NButton,
  NCheckbox,
  NDrawer,
  NDrawerContent,
  NInput,
  NInputNumber,
  NTabs,
  NTabPane,
  useMessage
} from 'naive-ui'
import {
  base64Codec,
  cronNext,
  genPassword,
  jsonFormat,
  lineDiff,
  tsConvert,
  urlCodec,
  type DiffLine,
  type PasswordOptions,
  type TsResult
} from '../utils/toolbox'

const props = defineProps<{ show: boolean }>()
const emit = defineEmits<{ (e: 'update:show', v: boolean): void }>()

const message = useMessage()

/** 复制到剪贴板并提示（空内容不复制） */
function copy(text: string): void {
  if (!text) return
  void navigator.clipboard.writeText(text)
  message.success('已复制')
}

// ============ 时间戳 ============
const tsInput = ref('')
/** 输入即转（10 位秒 / 13 位毫秒 / 日期串），结果为空提示格式 */
const tsResult = computed<TsResult | null>(() => tsConvert(tsInput.value))
/** 展示行（显式列出避免对象键序遍历） */
const tsRows = computed(() => {
  const r = tsResult.value
  if (!r) return [] as { label: string; value: string }[]
  return [
    { label: '本地', value: r.local },
    { label: 'UTC', value: r.utc },
    { label: '秒级', value: r.sec },
    { label: '毫秒级', value: r.ms }
  ]
})

// ============ JSON ============
const jsonSrc = ref('')
const jsonOut = ref<{ text: string; error: string }>({ text: '', error: '' })

function doJson(mode: 'pretty' | 'min'): void {
  jsonOut.value = jsonFormat(jsonSrc.value, mode)
}

// ============ URL 编解码 ============
const urlSrc = ref('')
const urlOut = ref<{ text: string; error: string }>({ text: '', error: '' })

function doUrl(mode: 'encode' | 'decode'): void {
  urlOut.value = urlCodec(urlSrc.value, mode)
}

// ============ Base64 ============
const b64Src = ref('')
const b64Out = ref<{ text: string; error: string }>({ text: '', error: '' })

function doB64(mode: 'encode' | 'decode'): void {
  b64Out.value = base64Codec(b64Src.value, mode)
}

// ============ Cron ============
const cronInput = ref('*/5 * * * *')
/** 输入即算接下来 5 次执行时间 */
const cronResult = computed(() => cronNext(cronInput.value))

// ============ 密码生成 ============
const pwdOpts = reactive<PasswordOptions>({
  length: 16,
  lower: true,
  upper: true,
  digits: true,
  symbols: true,
  excludeAmbiguous: false
})
const pwd = ref('')

function genPwd(): void {
  pwd.value = genPassword(pwdOpts)
  if (!pwd.value) message.warning('至少勾选一种字符集')
}

// ============ 文本 Diff ============
const diffA = ref('')
const diffB = ref('')
const diffResult = ref<DiffLine[]>([])

function doDiff(): void {
  diffResult.value = lineDiff(diffA.value, diffB.value)
}
</script>

<template>
  <n-drawer
    :show="show"
    :width="440"
    placement="right"
    @update:show="(v: boolean) => emit('update:show', v)"
  >
    <n-drawer-content title="运维工具箱" closable>
      <n-tabs type="segment" size="small" animated>
        <!-- 时间戳 -->
        <n-tab-pane name="ts" tab="时间戳">
          <div class="tool-col">
            <n-input
              v-model:value="tsInput"
              size="small"
              placeholder="10 位秒 / 13 位毫秒 / 日期字符串"
              @keydown.enter.prevent
            />
            <n-button size="small" @click="tsInput = String(Math.floor(Date.now() / 1000))">此刻</n-button>
          </div>
          <template v-if="tsResult">
            <div class="out-row" v-for="row in tsRows" :key="row.label">
              <span class="out-label">{{ row.label }}</span>
              <code class="out-text">{{ row.value }}</code>
              <n-button size="tiny" quaternary @click="copy(row.value)">复制</n-button>
            </div>
          </template>
          <div v-else-if="tsInput" class="out-error">无法识别的时间格式</div>
        </n-tab-pane>

        <!-- JSON -->
        <n-tab-pane name="json" tab="JSON">
          <n-input
            v-model:value="jsonSrc"
            type="textarea"
            size="small"
            :autosize="{ minRows: 5, maxRows: 10 }"
            placeholder="粘贴 JSON 文本"
          />
          <div class="tool-col">
            <n-button size="small" @click="doJson('pretty')">美化</n-button>
            <n-button size="small" @click="doJson('min')">压缩</n-button>
          </div>
          <div v-if="jsonOut.error" class="out-error">{{ jsonOut.error }}</div>
          <template v-else-if="jsonOut.text">
            <n-input
              :value="jsonOut.text"
              type="textarea"
              size="small"
              readonly
              :autosize="{ minRows: 4, maxRows: 12 }"
            />
            <n-button size="small" style="margin-top: 6px" @click="copy(jsonOut.text)">复制结果</n-button>
          </template>
        </n-tab-pane>

        <!-- URL -->
        <n-tab-pane name="url" tab="URL">
          <n-input
            v-model:value="urlSrc"
            type="textarea"
            size="small"
            :autosize="{ minRows: 3, maxRows: 6 }"
            placeholder="待编码 / 解码的文本"
          />
          <div class="tool-col">
            <n-button size="small" @click="doUrl('encode')">编码</n-button>
            <n-button size="small" @click="doUrl('decode')">解码</n-button>
          </div>
          <div v-if="urlOut.error" class="out-error">{{ urlOut.error }}</div>
          <n-input
            v-else-if="urlOut.text"
            :value="urlOut.text"
            type="textarea"
            size="small"
            readonly
            :autosize="{ minRows: 2, maxRows: 6 }"
          />
        </n-tab-pane>

        <!-- Base64 -->
        <n-tab-pane name="b64" tab="Base64">
          <n-input
            v-model:value="b64Src"
            type="textarea"
            size="small"
            :autosize="{ minRows: 3, maxRows: 6 }"
            placeholder="原文 / Base64"
          />
          <div class="tool-col">
            <n-button size="small" @click="doB64('encode')">编码</n-button>
            <n-button size="small" @click="doB64('decode')">解码</n-button>
          </div>
          <div v-if="b64Out.error" class="out-error">{{ b64Out.error }}</div>
          <n-input
            v-else-if="b64Out.text"
            :value="b64Out.text"
            type="textarea"
            size="small"
            readonly
            :autosize="{ minRows: 2, maxRows: 6 }"
          />
        </n-tab-pane>

        <!-- Cron -->
        <n-tab-pane name="cron" tab="Cron">
          <div class="tool-col">
            <n-input v-model:value="cronInput" size="small" placeholder="分 时 日 月 周" />
          </div>
          <div v-if="cronResult.error" class="out-error">{{ cronResult.error }}</div>
          <template v-else>
            <div class="cron-hint">接下来 5 次执行（本地时区）</div>
            <div v-for="t in cronResult.times" :key="t" class="out-row">
              <code class="out-text">{{ t }}</code>
            </div>
          </template>
        </n-tab-pane>

        <!-- 密码生成 -->
        <n-tab-pane name="pwd" tab="密码">
          <div class="pwd-form">
            <n-input-number v-model:value="pwdOpts.length" size="small" :min="6" :max="64" style="width: 100px" />
            <n-checkbox v-model:checked="pwdOpts.lower" size="small">小写</n-checkbox>
            <n-checkbox v-model:checked="pwdOpts.upper" size="small">大写</n-checkbox>
            <n-checkbox v-model:checked="pwdOpts.digits" size="small">数字</n-checkbox>
            <n-checkbox v-model:checked="pwdOpts.symbols" size="small">符号</n-checkbox>
          </div>
          <n-checkbox v-model:checked="pwdOpts.excludeAmbiguous" size="small">排除易混字符（0O1lI|`'")</n-checkbox>
          <div class="tool-col">
            <n-button size="small" type="primary" @click="genPwd">生成</n-button>
            <n-button v-if="pwd" size="small" @click="copy(pwd)">复制</n-button>
          </div>
          <code v-if="pwd" class="pwd-out">{{ pwd }}</code>
        </n-tab-pane>

        <!-- Diff -->
        <n-tab-pane name="diff" tab="Diff">
          <div class="diff-label">原文</div>
          <n-input v-model:value="diffA" type="textarea" size="small" :autosize="{ minRows: 4, maxRows: 8 }" />
          <div class="diff-label">修改后</div>
          <n-input v-model:value="diffB" type="textarea" size="small" :autosize="{ minRows: 4, maxRows: 8 }" />
          <div class="tool-col">
            <n-button size="small" @click="doDiff">对比</n-button>
            <n-button v-if="diffResult.length" size="small" @click="diffResult = []">清空</n-button>
          </div>
          <div v-if="diffResult.length" class="diff-out">
            <div v-for="(l, i) in diffResult" :key="i" class="diff-line" :class="l.type">
              <span class="diff-sign">{{ l.type === 'add' ? '+' : l.type === 'del' ? '-' : ' ' }}</span>
              <span class="diff-text">{{ l.text }}</span>
            </div>
          </div>
        </n-tab-pane>
      </n-tabs>
    </n-drawer-content>
  </n-drawer>
</template>

<style scoped>
.tool-col {
  display: flex;
  gap: 8px;
  margin: 8px 0;
  align-items: center;
}
.out-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 3px 0;
}
.out-label {
  width: 44px;
  font-size: 12px;
  color: var(--text-faint);
  flex-shrink: 0;
}
.out-text {
  font-size: 12px;
  word-break: break-all;
  flex: 1;
}
.out-error {
  font-size: 12px;
  color: var(--danger);
  margin-top: 6px;
}
.cron-hint {
  font-size: 11px;
  color: var(--text-faint);
  margin-bottom: 4px;
}
.pwd-form {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-bottom: 8px;
  flex-wrap: wrap;
}
.pwd-out {
  display: block;
  font-size: 14px;
  padding: 8px 10px;
  background: var(--bg-active);
  border-radius: 4px;
  word-break: break-all;
}
.diff-label {
  font-size: 11px;
  color: var(--text-faint);
  margin: 6px 0 2px;
}
.diff-out {
  border: 1px solid var(--border);
  border-radius: 4px;
  max-height: 260px;
  overflow: auto;
  font-size: 12px;
}
.diff-line {
  display: flex;
  padding: 0 6px;
  line-height: 1.7;
  white-space: pre;
}
.diff-line.add {
  background: rgba(40, 160, 90, 0.12);
  color: var(--primary);
}
.diff-line.del {
  background: rgba(208, 48, 80, 0.1);
  color: var(--danger);
}
.diff-sign {
  width: 14px;
  flex-shrink: 0;
  font-weight: 600;
}
.diff-text {
  overflow-x: auto;
}
</style>
