import { defineStore } from 'pinia'
import { normalizeDir, parseCd, resolveCd } from '../utils/cd-track'

/** 一个终端会话的目录跟踪状态 */
interface TrackedSession {
  /** 所属服务器 */
  serverId: string
  /** 本次会话最近一次 cd 解析出的绝对目录；空 = 还没 cd 过（在 home） */
  dir?: string
  /** 最近一次输入的时间（同一服务器开多个终端时，文件面板跟随最近在用的那个） */
  at: number
  /** 最后一次目录来源（诊断显示用：shell 自报 / 命令解析） */
  source?: 'title' | 'osc7' | 'cd'
}

/**
 * 终端当前目录：按终端会话跟踪 cd，文件面板打开/切回时跟随到“最近在用的终端”所在目录。
 * 面板只在挂载那一刻读一次，所以内部用普通 Map，不需要响应式。
 * 跟随时机 = 面板不在期间终端目录变过（versions 计数）——面板里的手动导航不会被无谓地拉走。
 * 局限（纯客户端解析输入，不往服务器注入任何东西）：Tab 补全出来的路径、脚本/su 里的目录切换追不到，
 * 这时面板不会乱跳；跟踪到的目录打不开就静默留在原目录。
 */
export const useTerminalCwdStore = defineStore('terminalCwd', () => {
  /** terminalId -> 跟踪状态 */
  const sessions = new Map<string, TrackedSession>()
  /** serverId -> home 查询（登录用户的家目录，相对路径的解析基准；查询失败不缓存） */
  const homes = new Map<string, Promise<string>>()
  /** serverId -> 目录变化计数（每次 cd 解析成功 +1；面板据此判断“不在期间终端动没动过”） */
  const versions = new Map<string, number>()
  /** terminalId -> 目录写入序号（异步 home 查询晚到时不覆盖更新的目录，如先 cd sub 后立刻 cd /etc） */
  const dirSeq = new Map<string, number>()

  /** 发出一次目录更新序号（异步回调返回时校验） */
  function nextDirSeq(terminalId: string): number {
    const n = (dirSeq.get(terminalId) ?? 0) + 1
    dirSeq.set(terminalId, n)
    return n
  }

  function isLatestDirSeq(terminalId: string, seq: number): boolean {
    return (dirSeq.get(terminalId) ?? 0) === seq
  }

  /** 登录用户的 home（经 SFTP realpath 查询并缓存；查询失败不缓存，下次再试） */
  function homeOf(serverId: string): Promise<string> {
    let p = homes.get(serverId)
    if (!p) {
      p = window.api.sftpRealpath({ serverId, path: '.' }).then(
        (abs) => normalizeDir(abs),
        (e) => {
          homes.delete(serverId)
          throw e
        }
      )
      homes.set(serverId, p)
    }
    return p
  }

  /** 终端有输入：登记会话并刷新“最近在用”时间 */
  function touch(terminalId: string, serverId: string): void {
    const s = sessions.get(terminalId)
    if (s) s.at = Date.now()
    else sessions.set(terminalId, { serverId, at: Date.now() })
  }

  /** 统一写入：目录变了才记（连带来源），并给面板用的变化计数 +1 */
  function setDir(s: TrackedSession, dir: string | null, source: TrackedSession['source']): void {
    if (!dir || dir === s.dir) return
    s.dir = dir
    s.source = source
    versions.set(s.serverId, (versions.get(s.serverId) ?? 0) + 1)
  }

  /** 终端执行了一行命令：是可解析的 cd 就更新该终端所在目录 */
  function trackLine(terminalId: string, line: string): void {
    const s = sessions.get(terminalId)
    const target = parseCd(line)
    if (!s || target === null) return
    applyDir(s, target, terminalId)
  }

  /**
   * 终端输出里带 OSC 7（ESC]7;file://host/路径 BEL）时直接采用——这是 shell 自己报告的真实目录，
   * 比解析用户输入准（Tab 补全出来的路径、cd $变量 都能拿到）。
   * 没配置的 shell 不会输出，自动退回其他来源。
   */
  function reportCwd(terminalId: string, path: string): void {
    const s = sessions.get(terminalId)
    if (!s) return
    let decoded: string
    try {
      decoded = decodeURIComponent(path)
    } catch {
      decoded = path // 远端输出畸形 % 编码：忽略解码，避免抛 URIError 打断事件回调
    }
    nextDirSeq(terminalId)
    setDir(s, normalizeDir(decoded), 'osc7')
  }

  /**
   * 终端标题上报目录：Ubuntu/Debian/CentOS 默认 bashrc 每次显示提示符前都会输出
   * `ESC]0;用户@主机:路径 BEL`（PROMPT_COMMAND 设置的窗口标题），路径是命令执行完的真实 cwd。
   * 形如 user@host:/data/app、user@host:~、user@host:~/x；只认这三种，自定义标题不误判。
   * 这是无需任何配置的最可靠来源（比猜用户输入强得多）。
   */
  function reportTitle(terminalId: string, path: string): void {
    const s = sessions.get(terminalId)
    if (!s) return
    const seq = nextDirSeq(terminalId)
    if (path === '~') {
      void homeOf(s.serverId)
        .catch(() => '')
        .then((h) => {
          if (isLatestDirSeq(terminalId, seq)) setDir(s, h || null, 'title')
        })
    } else if (path.startsWith('~/')) {
      void homeOf(s.serverId)
        .catch(() => '')
        .then((h) => {
          if (isLatestDirSeq(terminalId, seq)) setDir(s, h ? normalizeDir(h + path.slice(1)) : null, 'title')
        })
    } else {
      setDir(s, normalizeDir(path), 'title')
    }
  }

  /**
   * 记录 cd 目标：绝对路径不需要查 home，必须立即生效——否则"cd 完马上点文件"时查询还没回来，
   * 面板会落到旧目录；相对路径 / ~ / cd（回 home）才需要 home 作基准。
   */
  function applyDir(s: TrackedSession, target: string, terminalId: string): void {
    const seq = nextDirSeq(terminalId)
    if (target.startsWith('/')) {
      setDir(s, normalizeDir(target), 'cd')
      return
    }
    void homeOf(s.serverId)
      .catch(() => '')
      .then((home) => {
        if (!isLatestDirSeq(terminalId, seq)) return // 等待期间已有更新的目录命令
        setDir(s, home ? resolveCd(target, s.dir ?? home, home) : null, 'cd')
      })
  }

  /** 会话重新开始（重新连接后是新 shell，从 home 出发）：清掉已跟踪的目录 */
  function reset(terminalId: string): void {
    nextDirSeq(terminalId)
    const s = sessions.get(terminalId)
    if (s) delete s.dir
  }

  /** 服务器重新连上：它的终端全是新 shell（回到 home），已跟踪的目录都不作数了 */
  function resetServer(serverId: string): void {
    let changed = false
    for (const s of sessions.values()) {
      if (s.serverId === serverId && s.dir !== undefined) {
        delete s.dir
        changed = true
      }
    }
    if (changed) versions.set(serverId, (versions.get(serverId) ?? 0) + 1)
  }

  /** 终端关闭/结束：不再参与跟随 */
  function forget(terminalId: string): void {
    sessions.delete(terminalId)
    dirSeq.delete(terminalId)
  }

  /**
   * 文件面板该跟随的目录：最近在用的那个终端所在目录（没 cd 过 = home）。
   * 该服务器没有打开的终端时返回 undefined。
   */
  async function cwdOf(serverId: string): Promise<string | undefined> {
    let latest: TrackedSession | undefined
    for (const s of sessions.values()) {
      if (s.serverId === serverId && (!latest || s.at > latest.at)) latest = s
    }
    if (!latest) return undefined
    if (latest.dir) return latest.dir
    try {
      return await homeOf(serverId)
    } catch {
      return undefined
    }
  }

  /** 该服务器终端目录的变化计数（面板记录上次看到的值，不同才跟随） */
  function versionOf(serverId: string): number {
    return versions.get(serverId) ?? 0
  }

  /**
   * 同步读当前已知目录（诊断显示用）：最近在用终端的目录与来源。
   * 目录未知时返回 null。
   */
  function currentDirOf(serverId: string): { dir: string; source: TrackedSession['source'] } | null {
    let latest: TrackedSession | undefined
    for (const s of sessions.values()) {
      if (s.serverId === serverId && (!latest || s.at > latest.at)) latest = s
    }
    if (!latest?.dir) return null
    return { dir: latest.dir, source: latest.source }
  }

  return { homeOf, touch, trackLine, reportCwd, reportTitle, reset, resetServer, forget, cwdOf, versionOf, currentDirOf }
})
