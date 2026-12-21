import { reactive } from 'vue'
import { defineStore } from 'pinia'
import type { LogDataEvent, LogExitEvent } from '@shared/types'
import { onAppEvent } from '../utils'

/** 一个日志跟踪会话的渲染端状态（跨组件重建保留，关标签才销毁） */
export interface LogUiSession {
  /** 跟踪会话 ID */
  sessionId: string
  /** 服务器 ID */
  serverId: string
  /** 跟踪的文件路径 */
  path: string
  /** 已暂停（主进程背压挂起 tail） */
  paused: boolean
  /** 行缓冲（环形，超上限丢头部） */
  lines: string[]
  /** 被环形缓冲丢弃的行数（状态栏提示） */
  dropped: number
  /** 会话结束原因（null = 跟踪中） */
  exitReason: string | null
  /** 半行缓冲：跨 chunk 的行没有换行符时攒着 */
  pending: string
}

/** 环形缓冲上限 */
const MAX_LINES = 5000

/** sessionId -> 会话（响应式：视图直接读） */
export const logSessions = reactive<Record<string, LogUiSession>>({})

let wired = false
function wireEvents(): void {
  if (wired) return
  wired = true
  onAppEvent('logs:data', (e: LogDataEvent) => {
    const s = logSessions[e.sessionId]
    if (!s) return
    appendData(s, e.data)
  })
  onAppEvent('logs:exit', (e: LogExitEvent) => {
    const s = logSessions[e.sessionId]
    if (!s) return
    s.exitReason = e.reason
    // 剩余半行收尾
    if (s.pending) {
      s.lines.push(s.pending)
      s.pending = ''
    }
  })
}

/** 追加增量文本进环形缓冲（按行切分，半行攒着） */
function appendData(s: LogUiSession, data: string): void {
  s.pending += data
  const parts = s.pending.split('\n')
  s.pending = parts.pop() ?? ''
  for (const line of parts) s.lines.push(line)
  if (s.lines.length > MAX_LINES) {
    s.dropped += s.lines.length - MAX_LINES
    s.lines.splice(0, s.lines.length - MAX_LINES)
  }
}

/** sessionId 生成序号 */
let seq = 0

/**
 * 日志跟踪会话 store：渲染端状态 + IPC 动作。
 * 事件订阅挂模块级（同 terminals.ts 的 registry 模式）：切标签/组件重建不丢输出、不叠加订阅。
 */
export const useLogsStore = defineStore('logs', () => {
  /** 每个服务器当前选中的会话（切标签回来恢复选中态） */
  const selectedByServer = reactive<Record<string, string>>({})

  /** 打开一个新跟踪 */
  async function start(serverId: string, path: string): Promise<void> {
    wireEvents()
    const sessionId = `log-${++seq}-${Date.now()}`
    logSessions[sessionId] = {
      sessionId,
      serverId,
      path,
      paused: false,
      lines: [],
      dropped: 0,
      exitReason: null,
      pending: ''
    }
    selectedByServer[serverId] = sessionId
    try {
      await window.api.logStart({ serverId, sessionId, path, headLines: 200 })
    } catch (e) {
      logSessions[sessionId].exitReason = String(e)
    }
  }

  /** 停止并销毁会话（视图关闭单个会话时调用） */
  function stop(sessionId: string): void {
    const s = logSessions[sessionId]
    if (!s) return
    void window.api.logStop({ sessionId })
    delete logSessions[sessionId]
    if (selectedByServer[s.serverId] === sessionId) {
      const rest = Object.values(logSessions).filter((x) => x.serverId === s.serverId)
      selectedByServer[s.serverId] = rest[0]?.sessionId ?? ''
    }
  }

  /** 关闭某服务器标签时全部停掉（tabs.close 调用） */
  function stopAllOfServer(serverId: string): void {
    for (const s of Object.values(logSessions)) {
      if (s.serverId === serverId) stop(s.sessionId)
    }
  }

  function pause(sessionId: string): void {
    const s = logSessions[sessionId]
    if (!s || s.exitReason) return
    s.paused = true
    void window.api.logPause({ sessionId })
  }

  function resume(sessionId: string): void {
    const s = logSessions[sessionId]
    if (!s || s.exitReason) return
    s.paused = false
    void window.api.logResume({ sessionId })
  }

  /** 某服务器的全部会话 */
  function ofServer(serverId: string): LogUiSession[] {
    return Object.values(logSessions).filter((s) => s.serverId === serverId)
  }

  /** 某服务器当前选中的会话 */
  const selectedOf = (serverId: string): LogUiSession | null => {
    const id = selectedByServer[serverId]
    return (id && logSessions[id]) || null
  }

  /** 打开路径输入的默认值：上一次会话同前缀的目录 */
  const lastPathOf = (serverId: string): string => {
    const list = ofServer(serverId)
    return list.length ? (list[0].path ?? '') : ''
  }

  /** 清空某会话缓冲 */
  function clearBuffer(sessionId: string): void {
    const s = logSessions[sessionId]
    if (!s) return
    s.lines = []
    s.dropped = 0
    s.pending = ''
  }

  // 选中态记录（视图写入）暴露成方法，供视图在切会话时调用
  function select(serverId: string, sessionId: string): void {
    selectedByServer[serverId] = sessionId
  }

  return {
    selectedByServer,
    start,
    stop,
    stopAllOfServer,
    pause,
    resume,
    ofServer,
    selectedOf,
    lastPathOf,
    clearBuffer,
    select
  }
})
