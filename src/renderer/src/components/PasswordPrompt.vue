<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { NIcon, NInput } from 'naive-ui'
import { KeyOutline } from '@vicons/ionicons5'
import { useAppStore } from '../stores/app'

/**
 * 终端密码快捷填充弹层（Alt+P）：
 * 从密码库选择条目，主进程解密后直接写入终端并回车（明文不回渲染层）。
 */
const props = defineProps<{ show: boolean; terminalId: string }>()
const emit = defineEmits<{
  (e: 'update:show', v: boolean): void
  (e: 'filled', name: string): void
  (e: 'failed', error: string): void
}>()

const appStore = useAppStore()
const keyword = ref('')
const selectedIndex = ref(0)
const inputRef = ref<{ focus: () => void } | null>(null)

const filtered = computed(() => {
  const k = keyword.value.trim().toLowerCase()
  const list = appStore.credentials
  if (!k) return list
  return list.filter((c) => c.name.toLowerCase().includes(k) || (c.remark ?? '').toLowerCase().includes(k))
})

watch(filtered, () => (selectedIndex.value = 0))
watch(
  () => props.show,
  (v) => {
    if (v) {
      keyword.value = ''
      selectedIndex.value = 0
      // 抢回焦点：否则焦点留在终端，↑↓ 导航失效
      void nextTick(() => inputRef.value?.focus())
    }
  }
)

/** 全局 Esc 关闭（捕获阶段，同时阻断 Esc 穿透到终端） */
function globalEsc(e: KeyboardEvent): void {
  if (e.key === 'Escape' && props.show) {
    e.preventDefault()
    e.stopImmediatePropagation()
    emit('update:show', false)
  }
}
watch(
  () => props.show,
  (v) => {
    if (v) window.addEventListener('keydown', globalEsc, true)
    else window.removeEventListener('keydown', globalEsc, true)
  },
  { immediate: true }
)
onBeforeUnmount(() => window.removeEventListener('keydown', globalEsc, true))

/** 选中条目：主进程解密写入终端 */
async function pick(id: string, name: string): Promise<void> {
  emit('update:show', false)
  const r = await window.api.credentialFill({ credentialId: id, terminalId: props.terminalId })
  if (r.ok) emit('filled', name)
  else emit('failed', r.error ?? '填充失败')
}

function onKeydown(e: KeyboardEvent): void {
  if (e.key === 'ArrowDown') {
    e.preventDefault()
    selectedIndex.value = Math.min(selectedIndex.value + 1, filtered.value.length - 1)
  } else if (e.key === 'ArrowUp') {
    e.preventDefault()
    selectedIndex.value = Math.max(selectedIndex.value - 1, 0)
  } else if (e.key === 'Enter') {
    const item = filtered.value[selectedIndex.value]
    if (item) void pick(item.id, item.name)
  } else if (e.key === 'Escape') {
    emit('update:show', false)
  }
}
</script>

<template>
  <div v-if="show" class="pwd-mask" @click.self="emit('update:show', false)">
    <div class="pwd-panel">
      <div class="pwd-head">
        <n-icon :size="14" class="pwd-icon"><KeyOutline /></n-icon>
        <span>选择要填充的密码（将自动输入并回车）</span>
      </div>
      <n-input
        ref="inputRef"
        v-model:value="keyword"
        size="small"
        placeholder="搜索名称/备注…（↑↓ 选择，回车填充，Esc 关闭）"
        autofocus
        @keydown="onKeydown"
      />
      <div class="pwd-list">
        <div v-if="!filtered.length" class="pwd-empty">
          密码库为空，去 设置 → 密码库 添加
        </div>
        <div
          v-for="(item, i) in filtered"
          :key="item.id"
          class="pwd-item"
          :class="{ selected: i === selectedIndex }"
          @click="pick(item.id, item.name)"
          @mousemove="selectedIndex = i"
        >
          <span class="pwd-name">{{ item.name }}</span>
          <span v-if="item.remark" class="pwd-remark">{{ item.remark }}</span>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.pwd-mask {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.35);
  z-index: 100;
  display: flex;
  justify-content: center;
  align-items: flex-start;
  padding-top: 18vh;
}
.pwd-panel {
  width: 420px;
  background: var(--bg-panel);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 10px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  box-shadow: 0 12px 40px rgba(0, 0, 0, 0.4);
}
.pwd-head {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--text-dim);
  padding: 0 2px;
}
.pwd-icon {
  color: var(--warn);
}
.pwd-list {
  max-height: 280px;
  overflow-y: auto;
}
.pwd-empty {
  padding: 20px 0;
  text-align: center;
  color: var(--text-faint);
  font-size: 12px;
}
.pwd-item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 12px;
  border-radius: 5px;
  cursor: pointer;
  font-size: 13px;
}
.pwd-item.selected {
  background: var(--bg-active);
}
.pwd-name {
  flex: 1;
}
.pwd-remark {
  font-size: 11px;
  color: var(--text-faint);
}
</style>
