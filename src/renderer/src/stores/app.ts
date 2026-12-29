import { computed, reactive, ref } from 'vue'
import { defineStore } from 'pinia'
import type { AppData, ConnStatus, ConnStatusEvent, ForwardRuntime } from '@shared/types'

/**
 * 应用配置 + 实时状态 store：
 * servers/groups/quickCommands/forwards/settings 为持久化数据（经 IPC 读写），
 * connStatus/connError/forwardRuntime 为主进程推送的实时状态。
 */
export const useAppStore = defineStore('app', () => {
  const data = ref<AppData | null>(null)
  /** serverId -> 连接状态 */
  const connStatus = reactive<Record<string, ConnStatus>>({})
  /** serverId -> 最近错误 */
  const connError = reactive<Record<string, string>>({})
  /** ruleId -> 转发规则运行状态 */
  const forwardRuntime = reactive<Record<string, ForwardRuntime>>({})

  /** 首次加载全部配置 */
  async function load(): Promise<void> {
    data.value = await window.api.getConfig()
  }

  const servers = computed(() => data.value?.servers ?? [])
  const groups = computed(() => data.value?.groups ?? [])
  /** 部署方案分组（独立于服务器分组 groups） */
  const deployGroups = computed(() => data.value?.deployGroups ?? [])
  const quickCommands = computed(() => data.value?.quickCommands ?? [])
  const credentials = computed(() => data.value?.credentials ?? [])
  const forwards = computed(() => data.value?.forwards ?? [])
  const settings = computed(
    () =>
      data.value?.settings ?? {
        uiTheme: 'dark' as const,
        fontFamily: 'Cascadia Mono, Consolas, monospace',
        fontSize: 14,
        terminalTheme: 'dark' as const,
        cursorStyle: 'block' as const,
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
      }
  )

  function serverName(serverId: string): string {
    return servers.value.find((s) => s.id === serverId)?.name ?? serverId
  }

  /** conn:status 事件落地 */
  function applyConnStatus(e: ConnStatusEvent): void {
    connStatus[e.serverId] = e.status
    if (e.error) connError[e.serverId] = e.error
  }

  /** forward:runtime 事件落地 */
  function applyForwardRuntime(rt: ForwardRuntime): void {
    forwardRuntime[rt.ruleId] = rt
  }

  return {
    data,
    servers,
    groups,
    deployGroups,
    quickCommands,
    credentials,
    forwards,
    settings,
    connStatus,
    connError,
    forwardRuntime,
    load,
    serverName,
    applyConnStatus,
    applyForwardRuntime
  }
})
