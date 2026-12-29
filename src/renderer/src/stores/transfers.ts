import { computed, reactive, ref } from 'vue'
import { defineStore } from 'pinia'
import type { TransferTask } from '@shared/types'

/**
 * 传输队列 store：任务列表 + 实时速率（滑动窗口估算）。
 */
export const useTransfersStore = defineStore('transfers', () => {
  const tasks = ref<TransferTask[]>([])
  /** taskId -> 速率（字节/秒） */
  const speeds = reactive<Record<string, number>>({})
  /** 速率估算的滑动窗口锚点 */
  const anchors: Record<string, { bytes: number; at: number }> = {}

  /** 应用一次任务快照（事件推送/初始加载共用） */
  function apply(t: TransferTask): void {
    const idx = tasks.value.findIndex((x) => x.id === t.id)
    if (idx < 0) tasks.value.push(t)
    else tasks.value.splice(idx, 1, t)

    const now = Date.now()
    if (t.status === 'transferring') {
      const prev = anchors[t.id]
      if (!prev) {
        anchors[t.id] = { bytes: t.transferredBytes, at: now }
      } else if (now - prev.at >= 600) {
        speeds[t.id] = Math.max(0, (t.transferredBytes - prev.bytes) / ((now - prev.at) / 1000))
        anchors[t.id] = { bytes: t.transferredBytes, at: now }
      }
    } else {
      delete speeds[t.id]
      delete anchors[t.id]
    }
  }

  /** 初始化：拉取存量任务 */
  async function init(): Promise<void> {
    for (const t of await window.api.transfers()) apply(t)
  }

  const activeCount = computed(
    () => tasks.value.filter((t) => t.status === 'transferring' || t.status === 'queued').length
  )

  /** 清理已结束任务 */
  async function clearFinished(): Promise<void> {
    await window.api.transfersClear()
    const removed = tasks.value.filter((t) => t.status !== 'transferring' && t.status !== 'queued')
    for (const t of removed) {
      delete speeds[t.id]
      delete anchors[t.id]
    }
    tasks.value = tasks.value.filter((t) => t.status === 'transferring' || t.status === 'queued')
  }

  return { tasks, speeds, activeCount, apply, init, clearFinished }
})
