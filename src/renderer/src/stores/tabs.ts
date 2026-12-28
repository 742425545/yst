import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import type { TabInfo, TabType } from '@shared/types'
import { useAppStore } from './app'
import { useLogsStore } from './logs'
import { terminalRegistry } from './terminals'
import { paneSessions } from '../utils/pane-layout'

let seq = 0

/** 各类型标签的标题后缀 */
const TITLE_MAP: Record<TabType, string> = {
  terminal: '',
  sftp: ' · 文件',
  monitor: ' · 监控',
  forward: '',
  deploy: '',
  docker: ' · Docker',
  logs: ' · 日志',
  batch: ''
}

/**
 * 标签显示名：跟随服务器名实时变化（重命名服务器后不能还显示旧名）；容器终端等自定义标题保留。
 * 标签栏与命令面板共用这一份。
 */
export function tabTitleOf(t: TabInfo): string {
  if (t.tabType === 'forward') return '端口转发'
  if (t.tabType === 'deploy') return '部署中心'
  if (t.tabType === 'batch') return '批量执行'
  if (t.execCommand) return t.title
  const name = useAppStore().serverName(t.serverId)
  return name + TITLE_MAP[t.tabType]
}

/**
 * 标签页 store：打开/关闭/激活。
 * 连接生命周期约定：该服务器第一个标签打开时发起连接；最后一个标签关闭时断开连接。
 */
export const useTabsStore = defineStore('tabs', () => {
  const tabs = ref<TabInfo[]>([])
  const activeId = ref('')

  const activeTab = computed(() => tabs.value.find((t) => t.id === activeId.value) ?? null)

  /**
   * 打开标签：terminal 可开多个；sftp/monitor 每服务器唯一；forward/deploy 全局唯一（serverId 为空）
   * @param opts.execCommand terminal 标签以 exec 模式执行该命令（容器终端）
   * @param opts.title 覆盖默认标题
   * @param opts.pinned 打开即固定（排最前，不随批量关闭）
   */
  async function open(
    serverId: string,
    tabType: TabType,
    opts?: { execCommand?: string; title?: string; pinned?: boolean }
  ): Promise<void> {
    if (tabType !== 'terminal') {
      const exist = tabs.value.find((t) => t.tabType === tabType && t.serverId === serverId)
      if (exist) {
        activeId.value = exist.id
        return
      }
    }
    const app = useAppStore()
    const isGlobal = tabType === 'forward' || tabType === 'deploy' || tabType === 'batch'
    const baseName =
      tabType === 'forward' ? '端口转发' : tabType === 'deploy' ? '部署中心' : tabType === 'batch' ? '批量执行' : app.serverName(serverId)
    const tab: TabInfo = {
      id: `tab-${++seq}-${Date.now()}`,
      tabType,
      serverId: isGlobal ? '' : serverId,
      title: opts?.title ?? `${baseName}${TITLE_MAP[tabType]}`,
      execCommand: opts?.execCommand,
      pinned: opts?.pinned
    }
    if (tab.pinned) {
      // 固定标签插在已有固定标签之后、其余标签之前
      const lastPinned = tabs.value.map((t) => !!t.pinned).lastIndexOf(true)
      tabs.value.splice(lastPinned + 1, 0, tab)
    } else {
      tabs.value.push(tab)
    }
    activeId.value = tab.id
    if (serverId) {
      // 发起连接（幂等：已连接时直接返回）
      await window.api.connect({ id: serverId }).catch(() => undefined)
    }
  }

  /** 切换固定状态：固定后排到最前（固定组内保持相对顺序） */
  function togglePin(tabId: string): void {
    const tab = tabs.value.find((t) => t.id === tabId)
    if (!tab) return
    tab.pinned = !tab.pinned
    tabs.value = [...tabs.value.filter((t) => t.pinned), ...tabs.value.filter((t) => !t.pinned)]
  }

  /** 关闭标签：通知主进程清理对应会话，最后一个标签关闭时断开连接 */
  function close(tabId: string): void {
    const idx = tabs.value.findIndex((t) => t.id === tabId)
    if (idx < 0) return
    const tab = tabs.value[idx]
    tabs.value.splice(idx, 1)
    if (tab.tabType === 'terminal') {
      // 主窗格 + 分屏窗格的全部会话一起关
      const sessionIds = paneSessions(tab.panes)
      for (const sid of sessionIds.length ? sessionIds : [tab.id]) {
        void window.api.termClose({ id: sid })
        terminalRegistry.dispose(sid)
      }
    } else if (tab.tabType === 'monitor') {
      void window.api.monitorToggle({ serverId: tab.serverId, enabled: false, intervalSec: 5 })
    } else if (tab.tabType === 'logs') {
      // 关闭日志标签：停掉该服务器全部跟踪会话（tail 通道不留尾巴）
      useLogsStore().stopAllOfServer(tab.serverId)
    }
    // 激活相邻标签
    if (activeId.value === tabId) {
      activeId.value = tabs.value[Math.min(idx, tabs.value.length - 1)]?.id ?? ''
    }
    // 该服务器已无标签 -> 断开连接（forward 标签 serverId 为空不影响）
    if (tab.serverId && !tabs.value.some((t) => t.serverId === tab.serverId)) {
      void window.api.disconnect({ id: tab.serverId })
    }
  }
  /**
   * 关闭某服务器的全部标签（断开按钮附带清理）
   */
  function closeAllOfServer(serverId: string): void {
    for (const t of tabs.value.filter((x) => x.serverId === serverId).map((x) => x.id)) close(t)
  }

  /** 拖拽排序：把 from 位置的标签移到 to 位置（激活标签不变，只改顺序） */
  function move(from: number, to: number): void {
    if (from === to || from < 0 || to < 0 || from >= tabs.value.length || to >= tabs.value.length) return
    const [t] = tabs.value.splice(from, 1)
    tabs.value.splice(to, 0, t)
  }

  return { tabs, activeId, activeTab, open, close, closeAllOfServer, move, togglePin }
})
