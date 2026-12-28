import { reactive } from 'vue'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import type { SearchAddon } from '@xterm/addon-search'
import { onAppEvent } from '../utils'
import { deleteCwdBuffer } from '../utils/cd-track'
import { useTerminalCwdStore } from './terminal-cwd'

/** 终端会话的 UI 状态（跨组件重建保留：会话结束遮罩、zmodem 浮层与提示） */
export interface TerminalUi {
  /** 会话结束原因（null = 正常运行） */
  exitReason: string | null
  /** Zmodem 浮层状态 */
  zmodem: {
    active: boolean
    mode: '' | 'send' | 'recv'
    fileName: string
    transferred: number
    total: number
    /** 有待弹出的文件选择框（对端 rz：只弹一次，界面组件可能已重建） */
    pickRequested: boolean
    /** 待展示的结果提示（组件卸载期间结束的传输，切回后再弹一次） */
    notice?: { ok: boolean; text: string }
  }
}

/**
 * xterm 实例注册表（非响应式）：
 * 标签页切换/组件卸载时保留终端缓冲区，只有关闭标签才真正销毁。
 *
 * 终端事件订阅挂在这里而不是组件里：
 * MainLayout 只渲染当前标签，切走时组件卸载、切回时新建；订阅若挂在组件上，
 * 后台标签的输出会直接丢掉（切回看到的是离开那一刻的画面），反复切标签还会叠加订阅导致输出翻倍。
 */
const registry = new Map<string, { term: Terminal; fit: FitAddon; search: SearchAddon }>()

/** terminalId -> UI 状态（响应式，组件重建后状态不丢） */
export const terminalUi = reactive<Record<string, TerminalUi>>({})

/** 取（必要时初始化）终端 UI 状态 */
export function ensureTerminalUi(tabId: string): TerminalUi {
  let st = terminalUi[tabId]
  if (!st) {
    st = {
      exitReason: null,
      zmodem: { active: false, mode: '', fileName: '', transferred: 0, total: 0, pickRequested: false }
    }
    terminalUi[tabId] = st
  }
  return st
}

/** 已接好终端事件的 tabId 集合（注册表首次写入时接一次，之后不再重复） */
let wired = false
function wireEvents(): void {
  if (wired) return
  wired = true
  // 终端输出：只要实例还在（哪怕组件已卸载），一律写入缓冲区；同时抓 OSC 7 目录上报
  onAppEvent('terminal:data', (e) => {
    registry.get(e.terminalId)?.term.write(e.data)
    trackTerminalCwd(e.terminalId, e.data)
  })
  // 会话结束：记在 UI 状态里，切回标签时仍能看到"会话已结束 / 重新连接"
  onAppEvent('terminal:exit', (e) => {
    // 已关闭的标签不再重建 terminalUi 条目（主进程关闭通道的迟到事件直接忽略）
    if (!registry.has(e.terminalId) && !terminalUi[e.terminalId]) return
    ensureTerminalUi(e.terminalId).exitReason = e.reason
  })
  // Zmodem 进度/结束也走模块级：切标签期间结束，浮层不会卡住
  onAppEvent('zmodem:start', (e) => {
    if (!registry.has(e.terminalId) && !terminalUi[e.terminalId]) return
    const st = ensureTerminalUi(e.terminalId).zmodem
    st.active = true
    st.mode = e.mode
    st.fileName = ''
    st.transferred = 0
    st.total = 0
    // 对端 rz：需要弹文件选择框；交给界面组件消费（组件可能刚重建，切回时补弹）
    st.pickRequested = e.mode === 'send'
  })
  onAppEvent('zmodem:progress', (e) => {
    const st = terminalUi[e.terminalId]?.zmodem
    if (!st) return
    st.fileName = e.fileName
    st.transferred = e.transferred
    st.total = e.total
  })
  onAppEvent('zmodem:end', (e) => {
    const st = terminalUi[e.terminalId]?.zmodem
    if (!st) return
    st.active = false
    st.mode = ''
    st.notice = e.ok ? { ok: true, text: 'Zmodem 传输完成' } : { ok: false, text: e.error ?? '' }
  })
}

/**
 * 从终端输出中抓 OSC 7（`ESC]7;file://host/路径 BEL`）。
 * 现代 shell（zsh 默认、配了 PROMPT_COMMAND 的 bash）会输出当前目录，属于 shell 自报，
 * 比解析用户输入可靠；没配置的 shell 不输出，静默跳过（退回 cd 解析）。
 */
const OSC7_RE = /\u001b\]7;file:\/\/[^/\u0007\u001b]*(\/[^\u0007\u001b]*)/g
/** 窗口标题序列（OSC 0/2）：Ubuntu/CentOS 默认 bashrc 每次提示符都会输出 `用户@主机:目录` */
const OSC_TITLE_RE = /\u001b\](?:0|2);([^\u0007\u001b]*)/g

function trackTerminalCwd(terminalId: string, data: string): void {
  if (!data.includes('\u001b]')) return
  const cwdStore = useTerminalCwdStore()
  for (const m of data.matchAll(OSC7_RE)) {
    if (m[1]) cwdStore.reportCwd(terminalId, m[1])
  }
  // 标题形如 root@web01:/data/app —— 冒号后是 / 或 ~ 开头才当目录，自定义标题不会误判
  for (const m of data.matchAll(OSC_TITLE_RE)) {
    const title = m[1]
    const colon = title.indexOf(':')
    if (colon < 0) continue
    const p = title.slice(colon + 1)
    if (p === '~' || p.startsWith('~/') || p.startsWith('/')) {
      cwdStore.reportTitle(terminalId, p)
    }
  }
}

export const terminalRegistry = {
  get(tabId: string): { term: Terminal; fit: FitAddon; search: SearchAddon } | undefined {
    return registry.get(tabId)
  },
  set(tabId: string, v: { term: Terminal; fit: FitAddon; search: SearchAddon }): void {
    wireEvents()
    registry.set(tabId, v)
  },
  /** 关闭标签/窗格时销毁实例，统一清理 UI 状态、目录跟踪与输入行缓冲 */
  dispose(tabId: string): void {
    const v = registry.get(tabId)
    if (v) {
      try {
        v.term.dispose()
      } catch {
        /* 多次 dispose 容错 */
      }
      registry.delete(tabId)
    }
    delete terminalUi[tabId]
    try {
      useTerminalCwdStore().forget(tabId)
    } catch {
      /* Pinia 未激活（极少数卸载顺序）时忽略 */
    }
    deleteCwdBuffer(tabId)
  }
}
