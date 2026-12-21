<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import { NButton, NModal, useDialog, useMessage } from 'naive-ui'

/**
 * 远程文件在线编辑器（SFTP 面板双击/右键"编辑"打开）：
 * - 只处理小文本文件（主进程拦截二进制 / 非 UTF-8 / 超 2MB）
 * - 保存走 mtime 冲突检测：打开后被他人改过先弹确认，用户选"覆盖"才强写
 */
const props = defineProps<{ show: boolean; serverId: string; path: string }>()
const emit = defineEmits<{ (e: 'update:show', v: boolean): void; (e: 'saved'): void }>()

const message = useMessage()
const dialog = useDialog()

/** 读取中 / 保存中 */
const loading = ref(false)
const saving = ref(false)
/** 编辑区草稿 */
const draft = ref('')
/** 上次保存（或刚读取）的内容与 mtime：脏检查 + 冲突检测基准（reactive：保存后脏标记要即时清除） */
const saved = reactive({ content: '', mtimeSec: 0 })

const dirty = computed(() => draft.value !== saved.content)
const fileName = computed(() => props.path.replace(/.*\//, ''))
const lineCount = computed(() => draft.value.split('\n').length)

// 打开即读取全文；读失败（二进制/超大/权限）提示后自动关闭
watch(
  () => props.show,
  async (v) => {
    if (!v) return
    loading.value = true
    draft.value = ''
    saved.content = ''
    saved.mtimeSec = 0
    try {
      const r = await window.api.sftpReadFile({ serverId: props.serverId, path: props.path })
      draft.value = r.content
      saved.content = r.content
      saved.mtimeSec = r.mtimeSec
    } catch (e) {
      message.error(`${fileName.value}：${String(e)}`)
      emit('update:show', false)
    } finally {
      loading.value = false
    }
  }
)

/** 关闭请求（有未保存改动先确认；保存过就不问） */
function requestClose(): void {
  if (!dirty.value) {
    emit('update:show', false)
    return
  }
  dialog.warning({
    title: '放弃修改？',
    content: `${fileName.value} 有未保存的修改。`,
    positiveText: '放弃修改',
    negativeText: '继续编辑',
    onPositiveClick: () => emit('update:show', false)
  })
}

/** 保存（conflict=打开后被他人改过，弹确认后 force 重试） */
async function save(force = false): Promise<void> {
  if (loading.value || saving.value || (!force && !dirty.value)) return
  saving.value = true
  try {
    const r = await window.api.sftpWriteFile({
      serverId: props.serverId,
      path: props.path,
      content: draft.value,
      originMtimeSec: saved.mtimeSec,
      force
    })
    if (r.ok) {
      saved.content = draft.value
      saved.mtimeSec = r.mtimeSec ?? saved.mtimeSec
      message.success(`已保存：${fileName.value}`)
      emit('saved')
      return
    }
    if (r.conflict) {
      dialog.warning({
        title: '文件已被修改',
        content: '打开之后该文件在服务器上被改过（其他人或后台程序），覆盖会丢失对方的改动。',
        positiveText: '覆盖',
        negativeText: '取消',
        onPositiveClick: () => void save(true)
      })
      return
    }
    message.error(`保存失败：${r.error ?? '未知错误'}`)
  } catch (e) {
    message.error(`保存失败：${String(e)}`)
  } finally {
    saving.value = false
  }
}

/** 编辑区键盘：Ctrl+S 保存 */
function onKeydown(e: KeyboardEvent): void {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
    e.preventDefault()
    void save()
  }
}

/** 弹窗 show 变化出口：关闭且有未保存改动时转确认流程，其余直接透传 */
function onShowChange(v: boolean): void {
  if (v || !dirty.value) emit('update:show', v)
  else requestClose()
}
</script>

<template>
  <n-modal
    :show="show"
    preset="card"
    :title="`编辑远程文件 · ${fileName}${dirty ? ' *' : ''}`"
    style="width: 840px"
    :mask-closable="false"
    @update:show="onShowChange"
  >
    <div class="editor-body">
      <textarea
        v-model="draft"
        class="editor-area"
        spellcheck="false"
        :readonly="loading"
        placeholder="正在读取文件…"
        @keydown="onKeydown"
      />
    </div>
    <template #footer>
      <div class="editor-footer">
        <span class="meta path" :title="path">{{ path }}</span>
        <span class="meta">{{ lineCount }} 行 · {{ draft.length }} 字符{{ dirty ? ' · 未保存' : '' }}</span>
        <div class="actions">
          <n-button size="small" @click="requestClose">关闭</n-button>
          <n-button size="small" type="primary" :loading="saving" :disabled="!dirty" @click="save()">保存 (Ctrl+S)</n-button>
        </div>
      </div>
    </template>
  </n-modal>
</template>

<style scoped>
.editor-body {
  display: flex;
}
.editor-area {
  flex: 1;
  height: 54vh;
  min-height: 300px;
  resize: none;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--bg);
  color: var(--text);
  padding: 10px 12px;
  font-family: 'Cascadia Mono', Consolas, 'Courier New', monospace;
  font-size: 12.5px;
  line-height: 1.6;
  outline: none;
  tab-size: 4;
  white-space: pre;
  overflow: auto;
}
.editor-area:focus {
  border-color: var(--primary);
}
.editor-footer {
  display: flex;
  align-items: center;
  gap: 14px;
}
.meta {
  font-size: 11px;
  color: var(--text-faint);
}
.meta.path {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.actions {
  display: flex;
  gap: 8px;
}
</style>
