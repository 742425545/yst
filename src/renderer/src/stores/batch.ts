import { computed, reactive, ref } from 'vue'
import { defineStore } from 'pinia'
import type { BatchProgressEvent, BatchServerState } from '@shared/types'
import { useAppStore } from './app'
import { useTabsStore } from './tabs'

/**
 * 批量执行状态（Pinia 单例）：切标签/组件重建不丢勾选、命令与执行结果。
 * 主进程的 batch:progress 事件由 MainLayout 统一订阅后喂给 apply()，避免视图重复订阅泄漏。
 */
export const useBatchStore = defineStore('batch', () => {
  /** 勾选的目标服务器 ID */
  const selected = reactive(new Set<string>())
  /** 命令输入与超时 */
  const command = ref('')
  const timeoutSec = ref(30)
  /** 本轮运行 ID（一次执行一个，结束后可再跑） */
  const runId = ref('')
  /** 各服务器状态（runId 匹配的最近一轮） */
  const states = ref<BatchServerState[]>([])
  /** 已做过收尾的本轮 runId（全量快照会重复推，收尾只做一次） */
  const finishedRunId = ref('')

  /** 有执行进行中 */
  const running = computed(() => states.value.some((s) => s.status === 'running' || s.status === 'pending'))

  /** 汇总行 */
  const summary = computed(() => {
    const st = states.value
    return {
      total: st.length,
      success: st.filter((s) => s.status === 'success').length,
      error: st.filter((s) => s.status === 'error').length,
      timeout: st.filter((s) => s.status === 'timeout').length,
      running: st.filter((s) => s.status === 'running' || s.status === 'pending').length
    }
  })

  /** 主进程批量进度事件落地 */
  function apply(e: BatchProgressEvent): void {
    if (e.runId !== runId.value) return
    states.value = e.states
    // 全部结束时：对执行前未连接、现在无标签的服务器断开（hold 已释放，避免批量留下一堆闲置连接）
    if (
      finishedRunId.value !== e.runId &&
      e.states.every((s) => s.status !== 'pending' && s.status !== 'running')
    ) {
      finishedRunId.value = e.runId
      const tabsStore = useTabsStore()
      for (const s of e.states) {
        const hasTab = tabsStore.tabs.some((t) => t.serverId === s.serverId)
        if (!hasTab) void window.api.disconnect({ id: s.serverId }).catch(() => undefined)
      }
      // 刷新历史命令下拉（主进程已把本次命令写入 batchHistory）
      void window.api
        .getConfig()
        .then((d) => {
          useAppStore().data = d
        })
        .catch(() => undefined)
    }
  }

  /** 启动一轮批量（本地状态先就位，主进程跑完经事件回填） */
  async function launch(serverIds: string[]): Promise<void> {
    const id = `batch-${Date.now()}`
    runId.value = id
    finishedRunId.value = ''
    states.value = serverIds.map((sid) => ({
      serverId: sid,
      status: 'pending' as const,
      exitCode: null,
      durationMs: 0,
      output: ''
    }))
    try {
      await window.api.batchRun({
        runId: id,
        serverIds,
        command: command.value.trim(),
        timeoutSec: timeoutSec.value
      })
    } catch (e) {
      // 启动失败：不能一直停在"运行中"，标记错误并允许重试
      const msg = e instanceof Error ? e.message : String(e)
      states.value = states.value.map((s) => ({ ...s, status: 'error' as const, output: `启动失败：${msg}` }))
      finishedRunId.value = id
      throw e
    }
  }

  function cancel(): void {
    if (runId.value) void window.api.batchCancel({ id: runId.value }).catch(() => undefined)
  }

  return { selected, command, timeoutSec, runId, states, finishedRunId, running, summary, apply, launch, cancel }
})
