<script setup lang="ts">
import { reactive, ref } from 'vue'
import { NButton, NIcon, NInput, NModal, useDialog, useMessage } from 'naive-ui'
import { AddOutline, CreateOutline, KeyOutline, TrashOutline } from '@vicons/ionicons5'
import { useAppStore } from '../stores/app'

/**
 * 密码库管理弹窗（方案 B：展示态 + 编辑态）：
 * - 默认展示卡片（名称/掩码密码/备注），点「编辑」展开表单，行内「保存/取消」
 * - 保存即提交该条（增量），删除即时生效，无全局保存按钮
 * - 终端里 Alt+P 快捷填充
 */
const props = defineProps<{ show: boolean }>()
const emit = defineEmits<{ (e: 'update:show', v: boolean): void }>()

const appStore = useAppStore()
const message = useMessage()
const dialog = useDialog()

/** 编辑态：正在编辑的条目 id（'__new__' 表示新增未入库） */
const editingId = ref('')

/** 编辑表单（密码留空 = 不修改已存密码） */
const form = reactive({
  name: '',
  password: '',
  remark: '',
  hasPwd: false
})

/** 进入编辑态（已有条目） */
function startEdit(id: string, name: string, remark: string, hasPwd: boolean): void {
  editingId.value = id
  form.name = name
  form.password = ''
  form.remark = remark
  form.hasPwd = hasPwd
}

/** 新增：直接插入一张编辑态卡片 */
function startAdd(): void {
  editingId.value = '__new__'
  form.name = ''
  form.password = ''
  form.remark = ''
  form.hasPwd = false
}

function cancelEdit(): void {
  editingId.value = ''
  form.password = ''
}

const saving = ref(false)

/** 保存当前编辑条目（单条提交） */
async function saveEdit(): Promise<void> {
  if (saving.value) return // 防双击重入产生重复条目
  if (!form.name.trim()) {
    message.warning('请填写名称')
    return
  }
  // 新增必须填密码（编辑可留空表示沿用旧密码）；空密码存下去，填充时只会报"解密失败"
  if (editingId.value === '__new__' && !form.password) {
    message.warning('请填写密码')
    return
  }
  saving.value = true
  try {
    const id = editingId.value === '__new__' ? `c-${Date.now()}-${Math.random().toString(36).slice(2, 6)}` : editingId.value
    appStore.data = await window.api.credentialSave({
      item: { id, name: form.name.trim(), remark: form.remark || undefined },
      plainPassword: form.password
    })
    editingId.value = ''
    form.password = ''
    form.hasPwd = true
    message.success(`已保存：${form.name.trim()}`)
  } catch (e) {
    message.error(String(e))
  } finally {
    saving.value = false
  }
}

/** 删除（确认后即时生效） */
function remove(id: string, name: string): void {
  dialog.warning({
    title: '删除密码',
    content: `确定删除「${name}」？终端里将无法再填充该密码。`,
    positiveText: '删除',
    negativeText: '取消',
    onPositiveClick: async () => {
      try {
        appStore.data = await window.api.credentialDelete({ id })
        if (editingId.value === id) editingId.value = ''
        message.success('已删除')
      } catch (e) {
        message.error(`删除失败：${String(e)}`)
      }
    }
  })
}
</script>

<template>
  <n-modal
    :show="show"
    @update:show="(v: boolean) => { if (!v) { editingId = ''; form.password = '' } emit('update:show', v) }"
    preset="card"
    title="密码库"
    style="width: 640px"
  >
    <div class="hint">
      <n-icon :size="14" class="hint-icon"><KeyOutline /></n-icon>
      终端里按 <b>Alt+P</b> 搜索并自动填充（自动回车）；密码加密存储，填充时明文不经过剪贴板。
    </div>

    <div class="list">
      <div v-if="!appStore.credentials.length && editingId !== '__new__'" class="empty">
        还没有密码条目，点下方「＋ 添加密码」创建第一条
      </div>

      <!-- 新增卡片（编辑态，置顶） -->
      <div v-if="editingId === '__new__'" class="card editing">
        <div class="edit-area">
          <div class="field">
            <div class="field-label">名称</div>
            <n-input v-model:value="form.name" size="small" placeholder="如：生产-DB" autofocus style="width: 220px" @keydown.enter="saveEdit" />
          </div>
          <div class="field">
            <div class="field-label">密码</div>
            <n-input
              v-model:value="form.password"
              size="small"
              type="password"
              show-password-on="click"
              placeholder="密码"
              style="width: 260px"
              @keydown.enter="saveEdit"
            />
          </div>
          <div class="field">
            <div class="field-label">备注</div>
            <n-input v-model:value="form.remark" size="small" placeholder="备注（可选）" style="flex: 1" @keydown.enter="saveEdit" />
          </div>
          <div class="edit-actions">
            <n-button size="small" @click="cancelEdit">取消</n-button>
            <n-button size="small" type="primary" :loading="saving" @click="saveEdit">保 存</n-button>
          </div>
        </div>
      </div>

      <!-- 已有条目 -->
      <div v-for="c in appStore.credentials" :key="c.id" class="card" :class="{ editing: editingId === c.id }">
        <!-- 展示态 -->
        <div v-if="editingId !== c.id" class="view-row">
          <span class="view-name">{{ c.name }}</span>
          <span class="view-pwd">••••••</span>
          <span class="view-remark">{{ c.remark ?? '' }}</span>
          <n-button size="tiny" quaternary title="编辑" @click="startEdit(c.id, c.name, c.remark ?? '', true)">
            <template #icon><n-icon :size="14"><CreateOutline /></n-icon></template>
          </n-button>
          <n-button size="tiny" quaternary type="error" title="删除" @click="remove(c.id, c.name)">
            <template #icon><n-icon :size="14"><TrashOutline /></n-icon></template>
          </n-button>
        </div>
        <!-- 编辑态 -->
        <div v-else class="edit-area">
          <div class="field">
            <div class="field-label">名称</div>
            <n-input v-model:value="form.name" size="small" style="width: 220px" autofocus @keydown.enter="saveEdit" />
          </div>
          <div class="field">
            <div class="field-label">密码</div>
            <n-input
              v-model:value="form.password"
              size="small"
              type="password"
              show-password-on="click"
              :placeholder="form.hasPwd ? '已保存（输入则更新）' : '密码'"
              style="width: 260px"
              @keydown.enter="saveEdit"
            />
          </div>
          <div class="field">
            <div class="field-label">备注</div>
            <n-input v-model:value="form.remark" size="small" style="flex: 1" @keydown.enter="saveEdit" />
          </div>
          <div class="edit-actions">
            <n-button size="small" @click="cancelEdit">取消</n-button>
            <n-button size="small" type="primary" :loading="saving" @click="saveEdit">保 存</n-button>
          </div>
        </div>
      </div>
    </div>

    <div class="footer">
      <button v-if="editingId !== '__new__'" class="add-btn" @click="startAdd">
        <n-icon :size="14" style="margin-right: 4px; vertical-align: -2px"><AddOutline /></n-icon>添加密码
      </button>
    </div>
  </n-modal>
</template>

<style scoped>
.hint {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--text-dim);
  background: var(--bg-hover);
  border-radius: 6px;
  padding: 7px 10px;
  margin-bottom: 14px;
}
.hint b {
  color: var(--warn);
}
.hint-icon {
  color: var(--warn);
  flex-shrink: 0;
}
.list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 400px;
  overflow-y: auto;
}
.empty {
  padding: 28px 0;
  text-align: center;
  color: var(--text-faint);
  font-size: 12px;
}
.card {
  background: var(--bg-hover);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 10px 14px;
}
.card.editing {
  border-color: rgba(24, 160, 88, 0.45);
}
.view-row {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 26px;
}
.view-name {
  font-weight: 600;
}
.view-pwd {
  font-family: Consolas, monospace;
  color: var(--text-dim);
  letter-spacing: 1px;
}
.view-remark {
  flex: 1;
  color: var(--text-faint);
  font-size: 12px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.edit-area {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.field {
  display: flex;
  align-items: center;
  gap: 10px;
}
.field-label {
  width: 34px;
  font-size: 12px;
  color: var(--text-dim);
  flex-shrink: 0;
}
.edit-actions {
  display: flex;
  gap: 8px;
  justify-content: flex-end;
}
.footer {
  margin-top: 12px;
}
.add-btn {
  width: 100%;
  padding: 8px;
  border: 1px dashed var(--border);
  border-radius: 7px;
  color: var(--primary-bright);
  cursor: pointer;
  background: none;
  font-size: 13px;
}
.add-btn:hover {
  background: rgba(24, 160, 88, 0.08);
  border-color: rgba(24, 160, 88, 0.4);
}
</style>
