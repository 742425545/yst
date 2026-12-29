import { reactive, ref } from 'vue'
import { defineStore } from 'pinia'
import type { DeployLastRunRecord, DeployProfile, DeployRunEvent, DeployStepOverride, DeployStepType } from '@shared/types'
import { useAppStore } from './app'

/** 一次部署运行的汇总状态（事件流驱动） */
export interface DeployRunState {
  runId: string
  profileId: string
  status: 'running' | 'done' | 'failed' | 'canceled'
  startedAt: number
  events: DeployRunEvent[]
  /** 运行开始时的步骤快照（时间线下标按它对齐，之后的增删/排序不会让状态贴错步骤） */
  steps?: Array<{ id: string; name: string; type: DeployStepType; enabled: boolean }>
}

/**
 * 快速部署 store：接收主进程 'deploy:progress' 事件流并汇总运行状态，
 * 并保管部署中心的编辑状态（跨标签切换不丢）。
 * Pinia 不随标签切换卸载，部署中心切走再切回状态不丢（重启应用后清空）。
 */
export const useDeployStore = defineStore('deploy', () => {
  /** runId -> 运行状态 */
  const runs = reactive<Record<string, DeployRunState>>({})

  /** 持久化的各方案最近一次运行（应用启动时拉取；内存没有运行时用它回放，重启后日志不丢） */
  const lastRuns = ref<Record<string, DeployLastRunRecord>>({})

  /** 启动时加载持久化记录（MainLayout 调一次） */
  async function loadLastRuns(): Promise<void> {
    lastRuns.value = await window.api.getLastDeployRuns()
  }

  // ============ 编辑状态（跨标签保活） ============

  /** 当前选中的方案 ID */
  const selectedId = ref('')
  /** 编辑副本（含未保存改动；保存前不污染持久化数据） */
  const editing = ref<DeployProfile | null>(null)

  /** 设置编辑目标（传入持久化方案或新建草稿，内部深拷贝隔离） */
  function setEditing(id: string, profile: DeployProfile | null): void {
    selectedId.value = id
    editing.value = profile ? (JSON.parse(JSON.stringify(profile)) as DeployProfile) : null
  }

  /** deploy:progress 事件落地（MainLayout 全局分发时调用） */
  function apply(e: DeployRunEvent): void {
    let run = runs[e.runId]
    if (!run) {
      run = { runId: e.runId, profileId: e.profileId, status: 'running', startedAt: Date.now(), events: [] }
      runs[e.runId] = run
    }
    // 运行开始时抓一份步骤快照：时间线的下标以它为准，跑完后编辑步骤不会让状态错位
    if (e.kind === 'runStart' && !run.steps) {
      const p = useAppStore().data?.deployProfiles.find((x) => x.id === e.profileId)
      if (p) {
        run.steps = p.steps.map((s) => ({ id: s.id, name: s.name, type: s.type, enabled: s.enabled }))
      }
    }
    run.events.push(e)
    if (e.kind === 'runDone') run.status = 'done'
    else if (e.kind === 'runFail') run.status = 'failed'
    else if (e.kind === 'runCancel') run.status = 'canceled'
    const finishedRun = e.kind === 'runDone' || e.kind === 'runFail' || e.kind === 'runCancel'
    if (finishedRun) {
      // 主进程在部署结束时更新了方案的「最后部署」记录，重新拉取配置让左栏同步。
      // 放在 store 而不是页面里：部署期间切到其他标签，结束时页面已卸载也能刷新。
      void useAppStore().load()
      // 终态时修剪历史：每个方案只保留最近 3 次运行，避免事件流占内存
      const finished = Object.values(runs)
        .filter((r) => r.profileId === e.profileId && r.status !== 'running')
        .sort((a, b) => b.startedAt - a.startedAt)
      for (const old of finished.slice(3)) delete runs[old.runId]
    }
  }

  /** 某方案最近一次运行（含进行中）；内存里没有（如刚重启应用）时用持久化记录兜底 */
  function latestRunOf(profileId: string): DeployRunState | DeployLastRunRecord | null {
    let best: DeployRunState | null = null
    for (const r of Object.values(runs)) {
      if (r.profileId === profileId && (!best || r.startedAt > best.startedAt)) best = r
    }
    return best ?? lastRuns.value[profileId] ?? null
  }

  /** 启动部署（失败抛错，过程经事件推送；stepOverrides 为上传步骤的本次运行临时覆盖） */
  async function start(profileId: string, stepOverrides?: DeployStepOverride[]): Promise<void> {
    const r = await window.api.deployRun({ id: profileId, stepOverrides })
    if (!r.ok) throw new Error(r.error ?? '启动失败')
  }

  /** 取消进行中的部署 */
  function cancel(runId: string): void {
    void window.api.deployCancel({ id: runId })
  }

  return { runs, lastRuns, selectedId, editing, setEditing, loadLastRuns, apply, latestRunOf, start, cancel }
})
