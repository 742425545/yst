<script lang="ts">
import { deleteCwdBuffer, feedCwdBuffer, resetCwdBuffer } from '../../utils/cd-track'

/**
 * 终端键盘输入分发注册表（模块级，按 sessionId）：
 * xterm 实例跨标签复用，term.onData 只在创建时注册一次；若闭包直接绑组件方法，
 * 切标签后组件重建，键盘输入会走旧组件闭包（同步输入开关/活跃窗格/标签页状态全是旧的）。
 * 组件挂载时为每个会话登记一个指向当前组件 dispatchInput 的分发器。
 */
type InputDispatcher = (data: string) => void
const inputDispatchers = new Map<string, InputDispatcher>()

function registerInputDispatcher(sessionId: string, fn: InputDispatcher): () => void {
  inputDispatchers.set(sessionId, fn)
  return () => {
    if (inputDispatchers.get(sessionId) === fn) inputDispatchers.delete(sessionId)
  }
}

/** 分屏窗格序号（模块级，保证卸载重建后也不会复用已存在的 sessionId） */
let paneSeq = 0
</script>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Terminal } from '@xterm/xterm'
import type { ITheme } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebglAddon } from '@xterm/addon-webgl'
import { SearchAddon } from '@xterm/addon-search'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { NButton, NInput, NProgress, useMessage } from 'naive-ui'
import type { PaneLayout, QuickCommand, TabInfo, TerminalThemeName } from '@shared/types'
import PasswordPrompt from '../../components/PasswordPrompt.vue'
import { useAppStore } from '../../stores/app'
import { useTabsStore } from '../../stores/tabs'
import { useTerminalCwdStore } from '../../stores/terminal-cwd'
import { ensureTerminalUi, terminalRegistry } from '../../stores/terminals'
import { activeTerminalSession } from '../../stores/active-terminal'
import { paneCount, paneSessions, removePane, splitPane } from '../../utils/pane-layout'
import { qcApplyParams, qcCommandList, qcParams } from '../../utils/quick-command'
import { installImeCommitFallback } from '../../utils/ime-input'
import '@xterm/xterm/css/xterm.css'

const props = defineProps<{ tab: TabInfo }>()

const appStore = useAppStore()
const tabsStore = useTabsStore()
const cwdStore = useTerminalCwdStore()
const message = useMessage()

/** 终端配色主题表 */
const THEMES: Record<TerminalThemeName, ITheme> = {
  dark: {
    background: '#16181d',
    foreground: '#d4d7dd',
    cursor: '#e2e4e9',
    selectionBackground: '#3a5d8f',
    green: '#36ad6a',
    blue: '#5b8def',
    yellow: '#f2c97d',
    red: '#d03050',
    cyan: '#3fd1c7',
    magenta: '#b57bdd'
  },
  'solarized-dark': {
    background: '#002b36',
    foreground: '#839496',
    cursor: '#93a1a1',
    selectionBackground: '#073642',
    green: '#859900',
    blue: '#268bd2',
    yellow: '#b58900',
    red: '#dc322f',
    cyan: '#2aa198',
    magenta: '#d33682'
  },
  dracula: {
    background: '#282a36',
    foreground: '#f8f8f2',
    cursor: '#f8f8f2',
    selectionBackground: '#44475a',
    green: '#50fa7b',
    blue: '#bd93f9',
    yellow: '#f1fa8c',
    red: '#ff5555',
    cyan: '#8be9fd',
    magenta: '#ff79c6'
  },
  nord: {
    background: '#2e3440',
    foreground: '#d8dee9',
    cursor: '#d8dee9',
    selectionBackground: '#434c5e',
    green: '#a3be8c',
    blue: '#81a1c1',
    yellow: '#ebcb8b',
    red: '#bf616a',
    cyan: '#88c0d0',
    magenta: '#b48ead'
  },
  'one-dark': {
    background: '#282c34',
    foreground: '#abb2bf',
    cursor: '#61afef',
    selectionBackground: '#3e4451',
    green: '#98c379',
    blue: '#61afef',
    yellow: '#e5c07b',
    red: '#e06c75',
    cyan: '#56b6c2',
    magenta: '#c678dd'
  }
}

/** 终端 UI 状态（会话结束/ zmodem 浮层）存模块级：切标签后组件重建，这些状态不能丢 */
const ui = ensureTerminalUi(props.tab.id)
/** 会话是否已结束（退出/断开） */
const exited = computed(() => ui.exitReason)
/** 搜索框 */
const searchShow = ref(false)
const searchKeyword = ref('')
const searchInput = ref<InstanceType<typeof NInput> | null>(null)
// 搜索条弹出即聚焦输入框（autofocus 属性对动态挂载元素无效，需手动聚焦），
// 用户按 Ctrl+F 后直接打字、Esc 直接关
watch(searchShow, (v) => {
  if (v)
    void nextTick(() => {
      searchInput.value?.focus()
    })
  else focusTerm()
})

/** 密码快捷填充弹层（Alt+P） */
const pwdShow = ref(false)

/** 连接状态横幅：非连接态时置顶显示（锁屏回来一眼看清连接情况） */
const connBanner = computed<{ type: string; text: string } | null>(() => {
  const st = appStore.connStatus[props.tab.serverId] ?? 'disconnected'
  switch (st) {
    case 'connected':
      return null
    case 'connecting':
      return { type: 'connecting', text: '连接中…' }
    case 'reconnecting':
      return { type: 'reconnecting', text: '网络中断，正在自动重连…（期间命令不会送达，稍候即可）' }
    case 'error':
      return { type: 'error', text: `连接失败：${appStore.connError[props.tab.serverId] ?? '未知错误'}` }
    default:
      return { type: 'disconnected', text: '未连接' }
  }
})

/** Zmodem 交互状态（模块级，切标签期间结束也能正确收尾；分屏时取第一个有活动的窗格） */
const zmodem = computed(() => {
  for (const id of sessionIds.value) {
    const z = ensureTerminalUi(id).zmodem
    if (z.active || z.pickRequested || z.notice) return z
  }
  return ui.zmodem
})

// ============ 分屏布局 ============

/** 本 tab 的布局（无 = 单窗格，窗格 id = tab.id 保持兼容） */
const panes = computed<PaneLayout | undefined>(() => props.tab.panes)
/** 全部窗格 sessionId（单窗格时即 [tab.id]） */
const sessionIds = computed<string[]>(() => {
  const l = panes.value
  return l ? paneSessions(l) : [props.tab.id]
})
/** 活跃窗格（面板操作的目标；点击窗格/输入时更新） */
const activeSessionId = ref(props.tab.id)
watch(
  sessionIds,
  (ids) => {
    // 活跃窗格被关闭后回退到剩余的第一个
    if (!ids.includes(activeSessionId.value)) activeSessionId.value = ids[0] ?? props.tab.id
  },
  { immediate: true }
)
// 全局活跃终端会话（AI 助手"插入终端"的目标）；切走标签时由 onBeforeUnmount 清空
watch(
  activeSessionId,
  (id) => {
    activeTerminalSession.value = id
  },
  { immediate: true }
)

/** 窗格序号（显示用） */
function paneIndexOf(id: string): number {
  return sessionIds.value.indexOf(id)
}

/** 根部拆分方向：决定 2 窗格时左右排还是上下排（3/4 窗格退化为网格均分，方向不再细分） */
const rootDir = computed<'h' | 'v'>(() => (panes.value?.type === 'split' ? panes.value.dir : 'h'))

/** 拆分活跃窗格：新窗格 id 挂到 tab 上（布局树直接改 TabInfo，pinia 响应式生效） */
function doSplit(dir: 'h' | 'v'): void {
  const count = panes.value ? paneCount(panes.value) : 1
  if (count >= 4) return
  const newId = `${props.tab.id}-p${++paneSeq}`
  const target = activeSessionId.value
  // 无布局（单窗格）时从叶子起建
  const base: PaneLayout = panes.value ?? { type: 'leaf', sessionId: props.tab.id }
  props.tab.panes = splitPane(base, target, dir, newId)
  activeSessionId.value = newId
}

/** 关闭一个窗格：布局树收缩 + 主进程关闭会话 + 实例销毁 */
function closePane(sessionId: string): void {
  if (!panes.value || sessionId === props.tab.id) return // 主窗格随标签关闭，不单独关
  props.tab.panes = removePane(panes.value, sessionId)
  void window.api.termClose({ id: sessionId })
  terminalRegistry.dispose(sessionId)
  cwdStore.forget(sessionId)
  deleteCwdBuffer(sessionId)
  roMap.get(sessionId)?.disconnect()
  roMap.delete(sessionId)
  mountedEls.delete(sessionId)
}

// ============ 窗格挂载（单实例逻辑的泛化） ============

/** 活跃窗格的 xterm（面板操作目标） */
function activeTerm(): Terminal | null {
  return terminalRegistry.get(activeSessionId.value)?.term ?? null
}

/** 终端焦点归还（弹层关闭、切回标签、密码填充后继续敲命令） */
function focusTerm(): void {
  void nextTick(() => {
    try {
      activeTerm()?.focus()
    } catch {
      /* 终端实例可能已销毁 */
    }
  })
}

/** 消费待弹的 Zmodem 文件选择框（对端 rz；任一窗格触发都弹，组件可能是切换后重建的） */
function consumeZmodemPick(): void {
  for (const id of sessionIds.value) {
    const z = ensureTerminalUi(id).zmodem
    if (!z.pickRequested) continue
    z.pickRequested = false
    void pickAndSend(id)
  }
}

/** 消费 Zmodem 结果提示 */
function consumeZmodemNotice(): void {
  for (const id of sessionIds.value) {
    const z = ensureTerminalUi(id).zmodem
    const n = z.notice
    if (!n) continue
    z.notice = undefined
    if (n.ok) message.success(n.text)
    else if (n.text && n.text !== '已拒绝') message.warning(`Zmodem：${n.text}`)
  }
}

// 切回标签时补弹期间发生的事件（文件选择框 / 传输结果都已由模块级记录）
watch(
  () => sessionIds.value.flatMap((id) => {
    const z = ensureTerminalUi(id).zmodem
    return [z.pickRequested, z.notice]
  }),
  () => {
    consumeZmodemPick()
    consumeZmodemNotice()
  }
)

/** 会话（重新）开始：新 shell 从 home 出发，清掉旧的跟踪结果和半截输入 */
function resetCwdTracking(sessionId: string): void {
  cwdStore.reset(sessionId)
  resetCwdBuffer(sessionId)
}

/** 把一段输入喂给目录跟踪（容器终端的目录不在宿主机上，不跟踪） */
function trackCd(sessionId: string, data: string): void {
  if (props.tab.execCommand) return
  cwdStore.touch(sessionId, props.tab.serverId)
  for (const line of feedCwdBuffer(sessionId, props.tab.serverId, data)) cwdStore.trackLine(sessionId, line)
}

/** 终端输入的统一出口：键盘/粘贴都走这里，转发主进程之前先喂给目录跟踪 */
function sendInput(sessionId: string, data: string): void {
  trackCd(sessionId, data)
  void window.api.termWrite({ terminalId: sessionId, data })
}

// 为当前组件的全部窗格登记输入分发器（会话增删/组件重建时同步更新）
const registeredInputs = new Map<string, () => void>()
function refreshInputDispatchers(ids: string[]): void {
  for (const [id, un] of [...registeredInputs]) {
    if (!ids.includes(id)) {
      un()
      registeredInputs.delete(id)
    }
  }
  for (const id of ids) {
    if (registeredInputs.has(id)) continue
    registeredInputs.set(
      id,
      registerInputDispatcher(id, (data) => dispatchInput(id, data))
    )
  }
}
watch(sessionIds, refreshInputDispatchers, { immediate: true })

/** 分屏同步输入开关（持久化在本地；开启时键盘输入同步发到本标签全部窗格） */
const syncOn = ref(localStorage.getItem('yst:pane-sync') === '1')

/** 快速命令多步序列的定时器（组件卸载/标签关闭时清理） */
const quickTimers: ReturnType<typeof setTimeout>[] = []

function toggleSync(): void {
  syncOn.value = !syncOn.value
  localStorage.setItem('yst:pane-sync', syncOn.value ? '1' : '0')
  message.info(syncOn.value ? '同步输入已开启：敲键盘会发到本标签全部窗格（Ctrl+Alt+B 关闭）' : '同步输入已关闭')
}

/** 键盘输入分发：自己照常输入；同步开启且是多窗格时，同时发到其它窗格 */
function dispatchInput(sourceSessionId: string, data: string): void {
  sendInput(sourceSessionId, data)
  const others = sessionIds.value.filter((id) => id !== sourceSessionId)
  if (syncOn.value && others.length > 0) {
    void window.api.termBroadcast({ serverId: props.tab.serverId, data, sessionIds: others })
  }
}

/** 打开（或重开）一个窗格的终端会话 */
async function openSession(sessionId: string): Promise<void> {
  const reg = terminalRegistry.get(sessionId)
  const cols = reg?.term.cols ?? 80
  const rows = reg?.term.rows ?? 24
  ensureTerminalUi(sessionId).exitReason = null
  resetCwdTracking(sessionId)
  try {
    if (props.tab.execCommand) {
      // exec 模式（容器终端等）：带 pty 执行单条命令
      await window.api.termExecOpen({
        serverId: props.tab.serverId,
        terminalId: sessionId,
        cols,
        rows,
        command: props.tab.execCommand
      })
    } else {
      await window.api.termOpen({
        serverId: props.tab.serverId,
        terminalId: sessionId,
        cols,
        rows
      })
    }
  } catch (e) {
    // 关闭/销毁后的迟到失败不写回 terminalUi（避免泄漏/复活已删除状态）
    if (terminalRegistry.get(sessionId)) ensureTerminalUi(sessionId).exitReason = String(e)
  }
}

/** 窗格已挂载的容器元素（模板 ref 回调每次渲染都会被调，用引用相等短路重复挂载） */
const mountedEls = new Map<string, HTMLElement>()

/** 每窗格的 ResizeObserver（卸载时断开） */
const roMap = new Map<string, ResizeObserver>()

/** 组件是否仍存活（挂载流程含 await，卸载后不再继续写状态/绑监听） */
let alive = true

/** 一个窗格完成挂载（模板 ref 调用；含新建实例与复用两条路径） */
async function mountPane(sessionId: string, el: HTMLElement | null): Promise<void> {
  if (!el || !alive) return
  if (mountedEls.get(sessionId) === el) return
  mountedEls.set(sessionId, el)
  const existing = terminalRegistry.get(sessionId)
  /** 本次挂载实际使用的终端实例（新建时 existing 为空，提前返回会导致新终端永不注册尺寸/键盘监听） */
  let entry = existing
  if (existing) {
    // 标签切回：实例挂回 DOM，保留缓冲区；应用最新外观
    applyAppearance(sessionId)
    if (el !== existing.term.element?.parentElement) el.appendChild(existing.term.element as HTMLElement)
    doFit(sessionId)
  } else {
    const settings = appStore.settings
    const term = new Terminal({
      fontFamily: settings.fontFamily,
      fontSize: settings.fontSize,
      cursorStyle: settings.cursorStyle,
      cursorBlink: true,
      scrollback: 5000,
      theme: THEMES[settings.terminalTheme] ?? THEMES.dark
    })
    const fit = new FitAddon()
    const search = new SearchAddon()
    term.loadAddon(fit)
    term.loadAddon(search)
    // 终端内 URL 可点击：走受控 IPC（主进程只允许 http/https 交给系统浏览器）
    term.loadAddon(
      new WebLinksAddon((_event, uri) => {
        void window.api.openExternal({ url: uri })
      })
    )
    term.open(el)
    // 搜狗拼音 Shift 切英文时补齐被 xterm 丢弃的提交文本（详见工具内注释）
    installImeCommitFallback(term)
    // WebGL 渲染加速，失败自动回退默认 DOM 渲染
    let webgl: WebglAddon | null = null
    try {
      webgl = new WebglAddon()
      webgl.onContextLoss(() => {
        webgl?.dispose()
      })
      term.loadAddon(webgl)
    } catch {
      webgl = null
    }
    entry = { term, fit, search }
    terminalRegistry.set(sessionId, entry)
    doFit(sessionId)

    // 用户输入 -> 活跃窗格切换 + 目录跟踪 + 主进程（分发器按 sessionId 查当前组件，避免切标签后走旧闭包）
    term.onData((data) => {
      inputDispatchers.get(sessionId)?.(data)
    })
    // 选中即复制（设置开启时）
    term.onSelectionChange(() => {
      if (appStore.settings.copyOnSelect && term.hasSelection()) {
        void navigator.clipboard.writeText(term.getSelection())
      }
    })

    await openSession(sessionId)
  }

  // openSession 期间标签/窗格可能已关闭：不再给已销毁会话挂监听/状态
  if (!alive || terminalRegistry.get(sessionId) !== entry) return

  // 快捷键处理器每次挂载都重挂：xterm 实例是跨标签复用的，旧闭包指向已销毁组件的 ref，
  // 不重挂就会出现"切过一次标签后 Ctrl+F / Alt+P 毫无反应"
  terminalRegistry.get(sessionId)?.term.attachCustomKeyEventHandler((ev) => onKeydown(sessionId, ev))
  // 终端一打开就登记目录跟踪会话：shell 标题 / OSC 7 上报目录不依赖用户先敲过键
  if (!props.tab.execCommand) cwdStore.touch(sessionId, props.tab.serverId)

  // 右键：有选区则复制，无选区则粘贴
  el.addEventListener('contextmenu', (e) => onContextMenu(sessionId, e))
  // 容器尺寸变化 -> fit
  const ro = new ResizeObserver(() => doFit(sessionId))
  ro.observe(el)
  roMap.set(sessionId, ro)
}

onMounted(async () => {
  // 首窗格（或全部已有窗格）由模板 ref 回调挂载，这里做切回时的收尾
  focusTerm()
  consumeZmodemPick()
  consumeZmodemNotice()
})

onBeforeUnmount(() => {
  alive = false
  for (const ro of roMap.values()) ro.disconnect()
  roMap.clear()
  for (const un of registeredInputs.values()) un()
  registeredInputs.clear()
  for (const t of quickTimers) clearTimeout(t)
  quickTimers.length = 0
  // 切到非终端标签时清掉全局活跃会话（AI 助手据此禁用"插入终端"）
  if (sessionIds.value.includes(activeTerminalSession.value)) activeTerminalSession.value = ''
  // term 不销毁：registry 持有，切回标签继续用
  // 标签被关闭（不是切到别的标签）时回收目录跟踪状态（正常关闭路径已在 tabs.close→dispose 清理，这里兜底）
  if (!tabsStore.tabs.some((t) => t.id === props.tab.id)) {
    for (const id of sessionIds.value) {
      cwdStore.forget(id)
      deleteCwdBuffer(id)
    }
  }
})

/** 键盘快捷键（每次挂载重挂到复用的 xterm 实例上，保证闭包指向当前组件） */
function onKeydown(sessionId: string, ev: KeyboardEvent): boolean {
  // 分屏快捷键：Ctrl+Alt+方向（→ 右分屏 / ↓ 下分屏）
  if (ev.type === 'keydown' && ev.ctrlKey && ev.altKey && (ev.key === 'ArrowRight' || ev.key === 'ArrowDown')) {
    activeSessionId.value = sessionId
    doSplit(ev.key === 'ArrowRight' ? 'h' : 'v')
    return false
  }
  // Ctrl+Alt+B 分屏同步输入开关（sudo 等要输密码前一键关掉）
  if (ev.type === 'keydown' && ev.ctrlKey && ev.altKey && ev.key.toLowerCase() === 'b') {
    toggleSync()
    return false
  }
  // IME 组合期间与纯修饰键放行给输入法，不干预
  if (ev.isComposing || ev.keyCode === 229 || ev.key === 'Process' || ev.key === 'Shift') {
    return false
  }
  // Alt+P 呼出密码填充弹层
  if (ev.type === 'keydown' && ev.altKey && ev.key.toLowerCase() === 'p') {
    pwdShow.value = true
    return false
  }
  // Ctrl+F（含 Ctrl+Shift+F）呼出终端内搜索
  if (ev.type === 'keydown' && ev.ctrlKey && ev.key.toLowerCase() === 'f') {
    activeSessionId.value = sessionId
    searchShow.value = true
    return false
  }
  if (ev.type !== 'keydown' || !ev.ctrlKey || !ev.shiftKey) return true
  const k = ev.key.toLowerCase()
  const term = terminalRegistry.get(sessionId)?.term
  if (k === 'c') {
    const sel = term?.getSelection()
    if (sel) void navigator.clipboard.writeText(sel)
    term?.clearSelection()
    focusTerm()
    return false
  }
  if (k === 'v') {
    void navigator.clipboard.readText().then((t) => {
      if (t) dispatchInput(sessionId, t)
      focusTerm()
    })
    return false
  }
  // 命令面板快捷键放行到 window 层
  if (k === 'p') return false
  return true
}

function onContextMenu(sessionId: string, e: MouseEvent): void {
  e.preventDefault()
  const term = terminalRegistry.get(sessionId)?.term
  if (!term) return
  activeSessionId.value = sessionId
  const sel = term.getSelection()
  if (sel) {
    void navigator.clipboard.writeText(sel)
    term.clearSelection()
  } else {
    void navigator.clipboard.readText().then((t) => {
      if (t) dispatchInput(sessionId, t)
    })
  }
}

/** 自适应尺寸并同步主进程 */
function doFit(sessionId: string): void {
  const reg = terminalRegistry.get(sessionId)
  if (!reg) return
  const before = `${reg.term.cols}x${reg.term.rows}`
  try {
    reg.fit.fit()
  } catch {
    /* 容器未显示时忽略 */
  }
  if (`${reg.term.cols}x${reg.term.rows}` !== before) {
    void window.api.termResize({ terminalId: sessionId, cols: reg.term.cols, rows: reg.term.rows })
  }
}

/** 应用最新外观设置（字体/字号/主题/光标），标签切回时刷新 */
function applyAppearance(sessionId: string): void {
  const term = terminalRegistry.get(sessionId)?.term
  if (!term) return
  const s = appStore.settings
  term.options.fontFamily = s.fontFamily
  term.options.fontSize = s.fontSize
  term.options.cursorStyle = s.cursorStyle
  term.options.theme = THEMES[s.terminalTheme] ?? THEMES.dark
}

// 设置修改后即时刷新本组件的全部终端（之前必须切走标签再切回才生效）
watch(
  () => [appStore.settings.fontFamily, appStore.settings.fontSize, appStore.settings.cursorStyle, appStore.settings.terminalTheme],
  () => {
    for (const id of sessionIds.value) {
      applyAppearance(id)
      doFit(id)
    }
  }
)

/** Zmodem 发送：选文件并开始（作用于触发 rz 的那个窗格） */
async function pickAndSend(sessionId: string): Promise<void> {
  const paths = await window.api.openFilePicker({ title: '选择要上传的文件（Zmodem）', multiple: true })
  const z = ensureTerminalUi(sessionId).zmodem
  if (!paths.length) {
    void window.api.zmodemAction({ terminalId: sessionId, action: 'refuse' })
    z.active = false
    return
  }
  try {
    await window.api.zmodemSend({ terminalId: sessionId, filePaths: paths })
  } catch (e) {
    message.error(`Zmodem 发送失败：${String(e)}`)
    z.active = false
  }
}

/** 取消 Zmodem（取消当前有传输在进行的窗格） */
function cancelZmodem(): void {
  for (const id of sessionIds.value) {
    const z = ensureTerminalUi(id).zmodem
    if (z.active) void window.api.zmodemAction({ terminalId: id, action: 'cancel' })
  }
}

/** 快速命令发送：广播开启=该服务器全部终端；同步开启=本标签全部窗格；否则活跃窗格 */
function sendQuickCommand(command: string): void {
  const data = command + '\r'
  if (broadcastOn.value) {
    // 发到该服务器全部终端，目录也跟着变：只跟踪活跃窗格这一次
    trackCd(activeSessionId.value, data)
    void window.api.termBroadcast({ serverId: props.tab.serverId, data }).then((n) => {
      if (n > 1) message.success(`已广播到 ${n} 个会话`)
    })
  } else if (syncOn.value && sessionIds.value.length > 1) {
    // 分屏同步：命令进本标签全部窗格
    trackCd(activeSessionId.value, data)
    void window.api.termBroadcast({ serverId: props.tab.serverId, data, sessionIds: sessionIds.value })
  } else {
    sendInput(activeSessionId.value, data)
  }
}

/** 多步序列发送：逐条带 \r，间隔 150ms——pty 输入天然排队，快速连发也按序执行 */
function sendQuickCommands(commands: string[]): void {
  const send = (i: number): void => {
    if (!alive || i >= commands.length) return
    sendQuickCommand(commands[i])
    if (i + 1 < commands.length) quickTimers.push(setTimeout(() => send(i + 1), 150))
  }
  send(0)
}

/** 参数填写弹层（命令含 {占位符} 时先填值再发送） */
const qcPrompt = ref<{ commands: string[]; params: string[]; values: Record<string, string> } | null>(null)

/** 快速命令点击入口：无占位符直接发，有则弹层填参 */
function onQuickCommandClick(qc: QuickCommand): void {
  const commands = qcCommandList(qc)
  const params = qcParams(commands)
  if (!params.length) {
    sendQuickCommands(commands)
    return
  }
  qcPrompt.value = { commands, params, values: Object.fromEntries(params.map((p) => [p, ''])) }
  void nextTick(() => {
    ;(document.querySelector('.qc-param-panel input') as HTMLInputElement | null)?.focus()
  })
}

/** 填参完成：替换占位符后发送 */
function confirmQcPrompt(): void {
  const p = qcPrompt.value
  if (!p) return
  qcPrompt.value = null
  sendQuickCommands(p.commands.map((c) => qcApplyParams(c, p.values)))
  focusTerm()
}

/** 快速命令广播开关（持久化在本地） */
const broadcastOn = ref(localStorage.getItem('yst:broadcast') === '1')

function toggleBroadcast(): void {
  broadcastOn.value = !broadcastOn.value
  localStorage.setItem('yst:broadcast', broadcastOn.value ? '1' : '0')
  message.info(broadcastOn.value ? '广播已开启：快速命令发送到该服务器全部终端' : '广播已关闭')
}

/** 搜索（方向由 findNext / findPrevious 区分；作用于活跃窗格） */
function doSearch(backward: boolean): void {
  if (!searchKeyword.value) return
  const search = terminalRegistry.get(activeSessionId.value)?.search
  if (!search) return
  const decorations = { matchOverviewRuler: '#5b6270', activeMatchColorOverviewRuler: '#18a058' }
  if (backward) search.findPrevious(searchKeyword.value, { decorations })
  else search.findNext(searchKeyword.value, { decorations })
}

/** 活跃窗格的会话结束遮罩（分屏时每个窗格独立） */
function paneExited(sessionId: string): string | null {
  // 主窗格沿用模块级 ui（切标签不丢）；副窗格各自查
  return sessionId === props.tab.id ? ui.exitReason : ensureTerminalUi(sessionId).exitReason
}

/** 重开某个窗格的会话 */
function reopenPane(sessionId: string): void {
  void openSession(sessionId)
}

defineExpose({
  focus: (): void => activeTerm()?.focus()
})
</script>

<template>
  <div class="term-view">
    <!-- 连接状态横幅 -->
    <div v-if="connBanner" class="conn-banner" :class="connBanner.type">
      <span class="banner-dot" />
      <span class="banner-text">{{ connBanner.text }}</span>
      <span v-if="connBanner.type === 'connecting' || connBanner.type === 'reconnecting'" class="banner-spinner" />
    </div>

    <!-- 窗格区（按根拆分方向流式均分；单窗格时只有一个叶子） -->
    <div class="pane-root" :class="{ vertical: rootDir === 'v' }">
      <template v-for="id in sessionIds" :key="id">
        <div
          class="pane"
          :class="{ active: id === activeSessionId && sessionIds.length > 1 }"
          @mousedown="activeSessionId = id"
        >
          <div class="pane-term" :ref="(el: unknown) => void mountPane(id, el as HTMLElement | null)" />
          <!-- 窗格头部（多窗格才显示：序号 + 同步标记 + 关闭） -->
          <div v-if="sessionIds.length > 1" class="pane-head">
            <span v-if="syncOn" class="sync-mark" title="同步输入中：此窗格会跟随其它窗格的键盘输入">🔗</span>
            <span class="pane-no">{{ paneIndexOf(id) + 1 }}</span>
            <button
              v-if="id !== tab.id"
              class="pane-close"
              title="关闭窗格"
              @mousedown.stop
              @click="closePane(id)"
            >
              ×
            </button>
          </div>
          <!-- 窗格会话结束遮罩（分屏时每窗格独立；单窗格用下方全屏遮罩） -->
          <div v-if="sessionIds.length > 1 && paneExited(id)" class="pane-exit">
            <div class="pane-exit-text">{{ paneExited(id) }}</div>
            <n-button size="tiny" @mousedown.stop @click="reopenPane(id)">重连</n-button>
          </div>
        </div>
      </template>
    </div>

    <!-- 工具行：拆分按钮（始终可见，上限 4 窗格）+ 分屏同步输入开关（多窗格才有意义） -->
    <div class="pane-tools">
      <n-button size="tiny" title="向右拆分（Ctrl+Alt+→）" :disabled="sessionIds.length >= 4" @click="doSplit('h')">+ 左右</n-button>
      <n-button size="tiny" title="向下拆分（Ctrl+Alt+↓）" :disabled="sessionIds.length >= 4" @click="doSplit('v')">+ 上下</n-button>
      <button
        v-if="sessionIds.length > 1"
        class="sync-btn"
        :class="{ on: syncOn }"
        :title="syncOn ? '同步输入已开启：键盘输入发到本标签全部窗格（Ctrl+Alt+B 关闭）' : '开启同步输入：一个窗格敲键盘，全部窗格同步执行（Ctrl+Alt+B）'"
        @click="toggleSync"
      >
        {{ syncOn ? '🔗 同步中' : '🔗 同步' }}
      </button>
    </div>

    <!-- 搜索条 -->
    <div v-if="searchShow" class="search-bar">
      <n-input
        ref="searchInput"
        v-model:value="searchKeyword"
        size="tiny"
        placeholder="终端内搜索"
        style="width: 220px"
        @keydown.enter="doSearch(false)"
        @keydown.escape="searchShow = false"
      />
      <n-button size="tiny" @click="doSearch(false)">下一个</n-button>
      <n-button size="tiny" @click="doSearch(true)">上一个</n-button>
      <n-button size="tiny" @click="searchShow = false">关闭</n-button>
    </div>

    <!-- 快速命令栏 -->
    <div class="quick-bar" v-if="appStore.quickCommands.length">
      <button
        v-for="qc in appStore.quickCommands"
        :key="qc.id"
        class="quick-btn"
        :title="qcCommandList(qc).join('\n')"
        @click="onQuickCommandClick(qc)"
      >
        {{ qc.name }}<span v-if="qcParams(qcCommandList(qc)).length" class="quick-arg-mark">*</span>
      </button>
      <button
        class="quick-btn broadcast"
        :class="{ on: broadcastOn }"
        :title="broadcastOn ? '广播开启：快速命令发送到该服务器全部终端' : '广播关闭：仅发送到当前终端'"
        @click="toggleBroadcast"
      >
        {{ broadcastOn ? '📡 广播中' : '📡 广播' }}
      </button>
    </div>

    <!-- 快速命令参数填写弹层 -->
    <div v-if="qcPrompt" class="qc-param-panel">
      <div class="qc-param-title">填写参数后发送</div>
      <div v-for="p in qcPrompt.params" :key="p" class="qc-param-row">
        <span class="qc-param-name">{{ p }}</span>
        <n-input
          v-model:value="qcPrompt.values[p]"
          size="tiny"
          :placeholder="p"
          style="width: 180px"
          @keydown.enter="confirmQcPrompt"
          @keydown.escape="qcPrompt = null"
        />
      </div>
      <div class="qc-param-actions">
        <span class="qc-param-hint">共 {{ qcPrompt.commands.length }} 条命令</span>
        <n-button size="tiny" @click="qcPrompt = null">取消</n-button>
        <n-button size="tiny" type="primary" @click="confirmQcPrompt">发送</n-button>
      </div>
    </div>

    <!-- Zmodem 传输浮层 -->
    <div v-if="zmodem.active" class="zmodem-panel">
      <template v-if="zmodem.mode === 'recv'">
        <div class="zmodem-title">Zmodem 接收中：{{ zmodem.fileName || '等待文件…' }}</div>
        <nprogress
          type="line"
          :percentage="zmodem.total ? Math.min(100, (zmodem.transferred / zmodem.total) * 100) : 0"
          :show-indicator="false"
          style="width: 260px"
        />
        <span class="zmodem-size">{{ (zmodem.transferred / 1048576).toFixed(1) }} MB</span>
        <n-button size="tiny" @click="cancelZmodem">取消</n-button>
      </template>
      <template v-else>
        <div class="zmodem-title">Zmodem 发送：选择文件中…</div>
        <n-button size="tiny" @click="cancelZmodem">取消</n-button>
      </template>
    </div>

    <!-- 密码快捷填充弹层 -->
    <PasswordPrompt
      v-model:show="pwdShow"
      :terminal-id="activeSessionId"
      @filled="(n: string) => message.success(`已填充：${n}`)"
      @failed="(e: string) => message.error(e)"
    />

    <!-- 会话结束浮层（单窗格全屏遮罩；分屏时由各窗格的 pane-exit 接管） -->
    <div v-if="exited && sessionIds.length === 1" class="exit-mask">
      <div class="exit-box">
        <div class="exit-text">会话已结束{{ exited ? `（${exited}）` : '' }}</div>
        <div class="exit-actions">
          <n-button size="small" @click="reopenPane(tab.id)">重新连接</n-button>
          <n-button size="small" quaternary @click="tabsStore.close(props.tab.id)">关闭标签</n-button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.term-view {
  position: relative;
  display: flex;
  flex-direction: column;
  height: 100%;
  background: var(--bg);
}
.conn-banner {
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 5px 14px;
  font-size: 12px;
  flex-shrink: 0;
  border-bottom: 1px solid var(--border);
  animation: banner-in 0.25s ease;
}
@keyframes banner-in {
  from { opacity: 0; transform: translateY(-4px); }
  to { opacity: 1; transform: none; }
}
.banner-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex-shrink: 0;
}
.banner-spinner {
  width: 11px;
  height: 11px;
  border-radius: 50%;
  border: 1.5px solid currentColor;
  border-top-color: transparent;
  animation: spin 0.8s linear infinite;
  flex-shrink: 0;
  opacity: 0.8;
}
@keyframes spin {
  to { transform: rotate(360deg); }
}
.conn-banner.connecting {
  color: var(--text-dim);
  background: linear-gradient(90deg, var(--bg-panel), transparent);
}
.conn-banner.connecting .banner-dot {
  background: var(--text-dim);
  animation: dot-pulse 1.4s ease infinite;
}
.conn-banner.reconnecting {
  color: var(--warn);
  background: linear-gradient(90deg, rgba(240, 160, 32, 0.12), rgba(240, 160, 32, 0.02));
}
.conn-banner.reconnecting .banner-dot {
  background: var(--warn);
  animation: dot-pulse 0.9s ease infinite;
}
.conn-banner.error {
  color: var(--danger);
  background: linear-gradient(90deg, rgba(208, 48, 80, 0.12), rgba(208, 48, 80, 0.02));
}
.conn-banner.error .banner-dot {
  background: var(--danger);
}
.conn-banner.disconnected {
  color: var(--text-faint);
  background: var(--bg-panel);
}
.conn-banner.disconnected .banner-dot {
  background: var(--text-faint);
}
@keyframes dot-pulse {
  50% { opacity: 0.25; transform: scale(0.8); }
}
/* 窗格区：分屏容器（默认横排均分；根部按"上下"拆分时纵排） */
.pane-root {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-wrap: wrap;
  align-content: stretch;
}
.pane-root.vertical {
  flex-direction: column;
}
.pane {
  position: relative;
  flex: 1 1 50%;
  min-width: 0;
  min-height: 0;
  border-right: 1px solid var(--border);
}
.pane.active {
  outline: 1px solid var(--primary);
  outline-offset: -1px;
}
.pane-term {
  position: absolute;
  inset: 0;
  padding: 2px 0 2px 6px;
}
.pane-head {
  position: absolute;
  top: 2px;
  right: 6px;
  display: flex;
  gap: 4px;
  z-index: 6;
}
.pane-no {
  font-size: 10px;
  color: var(--text-faint);
  background: var(--bg-panel);
  border: 1px solid var(--border);
  border-radius: 3px;
  padding: 0 4px;
}
.pane-close {
  border: 1px solid var(--border);
  background: var(--bg-panel);
  color: var(--text-faint);
  border-radius: 3px;
  cursor: pointer;
  font-size: 11px;
  line-height: 1;
  padding: 1px 5px;
}
.pane-close:hover {
  color: var(--danger);
}
.pane-exit {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
  align-items: center;
  justify-content: center;
  background: rgba(10, 11, 14, 0.55);
  z-index: 5;
}
.pane-exit-text {
  font-size: 12px;
  color: #d4d7dd;
}
.pane-tools {
  display: flex;
  gap: 6px;
  padding: 3px 8px;
  border-top: 1px solid var(--border);
  background: var(--bg-panel);
  flex-shrink: 0;
}
.sync-btn {
  background: var(--bg-hover);
  border: 1px solid var(--border);
  color: var(--text-dim);
  border-radius: 4px;
  font-size: 12px;
  padding: 3px 12px;
  cursor: pointer;
  white-space: nowrap;
  margin-left: auto;
}
.sync-btn:hover {
  background: var(--border);
  color: #fff;
}
.sync-btn.on {
  color: #f0a020;
  border-color: rgba(240, 160, 32, 0.4);
  background: rgba(240, 160, 32, 0.1);
}
.sync-mark {
  font-size: 10px;
  color: #f0a020;
  background: rgba(240, 160, 32, 0.12);
  border: 1px solid rgba(240, 160, 32, 0.4);
  border-radius: 3px;
  padding: 0 3px;
}
.search-bar {
  position: absolute;
  top: 6px;
  right: 14px;
  display: flex;
  gap: 6px;
  align-items: center;
  background: var(--bg-panel);
  border: 1px solid var(--border);
  border-radius: 4px;
  padding: 4px 6px;
  z-index: 5;
}
.quick-bar {
  display: flex;
  gap: 6px;
  padding: 5px 8px;
  border-top: 1px solid var(--border);
  background: var(--bg-panel);
  overflow-x: auto;
  flex-shrink: 0;
}
.quick-btn {
  background: var(--bg-hover);
  border: 1px solid var(--border);
  color: var(--text-dim);
  border-radius: 4px;
  font-size: 12px;
  padding: 3px 12px;
  cursor: pointer;
  white-space: nowrap;
}
.quick-btn:hover {
  background: var(--border);
  color: #fff;
}
.quick-btn.broadcast {
  margin-left: auto;
  color: var(--text-dim);
}
.quick-btn.broadcast.on {
  color: #f0a020;
  border-color: rgba(240, 160, 32, 0.4);
  background: rgba(240, 160, 32, 0.1);
}
.quick-arg-mark {
  color: var(--primary-bright);
  margin-left: 2px;
}
.qc-param-panel {
  position: absolute;
  bottom: 46px;
  right: 14px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  background: var(--bg-panel);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 10px 12px;
  z-index: 6;
}
.qc-param-title {
  font-size: 12px;
}
.qc-param-row {
  display: flex;
  align-items: center;
  gap: 8px;
}
.qc-param-name {
  font-size: 12px;
  width: 80px;
  color: var(--text-dim);
  overflow: hidden;
  text-overflow: ellipsis;
}
.qc-param-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  justify-content: flex-end;
}
.qc-param-hint {
  font-size: 11px;
  color: var(--text-faint);
  margin-right: auto;
}
.zmodem-panel {
  position: absolute;
  top: 12px;
  right: 14px;
  display: flex;
  align-items: center;
  gap: 10px;
  background: var(--bg-panel);
  border: 1px solid var(--primary);
  border-radius: 6px;
  padding: 10px 14px;
  z-index: 6;
}
.zmodem-title {
  font-size: 12px;
}
.zmodem-size {
  font-size: 11px;
  color: var(--text-dim);
}
.exit-mask {
  position: absolute;
  inset: 0;
  background: rgba(10, 11, 14, 0.6);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 8;
}
.exit-box {
  background: var(--bg-panel);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 20px 28px;
  display: flex;
  flex-direction: column;
  gap: 14px;
  align-items: center;
}
.exit-text {
  font-size: 13px;
  color: var(--text);
}
.exit-actions {
  display: flex;
  gap: 10px;
}
</style>
