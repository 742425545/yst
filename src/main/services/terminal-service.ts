import { StringDecoder } from 'string_decoder'
import type { ClientChannel } from 'ssh2'
import type { TerminalBroadcastRequest, TerminalInput, TerminalResize, OpenTerminalRequest, OpenExecTerminalRequest } from '@shared/types'
import { connectionManager } from './connection-manager'
import { zmodemService } from './zmodem-service'

/** 一个终端会话（对应一个 shell/exec 通道 + 渲染端一个标签页） */
interface TerminalSession {
  terminalId: string
  serverId: string
  stream: ClientChannel | null
  cols: number
  rows: number
  /** UTF-8 跨 chunk 解码器，避免多字节字符被截断 */
  decoder: StringDecoder
  /** exec 模式：会话内执行的单条命令（docker exec -it 容器终端等）；无则 shell 模式 */
  command?: string
  /** 正在打开 shell 通道（重连恢复时跳过，避免与本次打开竞态成双通道） */
  opening: boolean
}

/**
 * 终端服务：shell 通道的打开/写入/缩放/关闭，输出经 Zmodem 序列检测后推送渲染进程。
 */
class TerminalService {
  /** terminalId -> 会话 */
  private readonly sessions = new Map<string, TerminalSession>()
  /** 事件推送（ipc 层注入） */
  emit: ((topic: string, payload: unknown) => void) | null = null

  /** 打开一个终端会话（建 shell 通道并开始转发数据） */
  async open(req: OpenTerminalRequest): Promise<void> {
    const existing = this.sessions.get(req.terminalId)
    if (existing) {
      if (existing.stream) return // 活通道：幂等
      // 死通道（shell 退出后点"重新连接"）：重开 shell
      await this.openShell(existing)
      this.emitBanner(req.terminalId, req.serverId)
      return
    }
    const session: TerminalSession = {
      terminalId: req.terminalId,
      serverId: req.serverId,
      stream: null,
      cols: req.cols,
      rows: req.rows,
      decoder: new StringDecoder('utf8'),
      opening: false
    }
    this.sessions.set(req.terminalId, session)
    await this.openShell(session)
    this.emitBanner(req.terminalId, req.serverId)
  }

  /** 打开一个 exec 终端会话（带 pty 执行单条命令，容器终端等场景） */
  async openExec(req: OpenExecTerminalRequest): Promise<void> {
    const existing = this.sessions.get(req.terminalId)
    if (existing) {
      if (existing.stream && existing.command === req.command) return // 幂等，防重复点击泄漏旧通道
      this.close(req.terminalId)
    }
    const session: TerminalSession = {
      terminalId: req.terminalId,
      serverId: req.serverId,
      stream: null,
      cols: req.cols,
      rows: req.rows,
      decoder: new StringDecoder('utf8'),
      command: req.command,
      opening: false
    }
    this.sessions.set(req.terminalId, session)
    await this.openShell(session)
    this.emitBanner(req.terminalId, req.serverId)
  }

  /** 为会话打开 shell/exec 通道（新建/重开/恢复共用），失败时抛出 */
  private async openShell(session: TerminalSession): Promise<void> {
    session.opening = true
    try {
      const client = await connectionManager.ensure(session.serverId)
      if (this.sessions.get(session.terminalId) !== session) throw new Error('会话已关闭')
      await new Promise<void>((resolve, reject) => {
        const onStream = (err: Error | undefined, stream: ClientChannel): void => {
          if (err) {
            reject(err)
            return
          }
          // 连接等待期间标签可能已关闭：通道到手后发现会话已移除，立即关闭避免孤儿 shell
          if (this.sessions.get(session.terminalId) !== session) {
            try {
              stream.close()
            } catch {
              /* 通道可能已关闭 */
            }
            reject(new Error('会话已关闭'))
            return
          }
          this.attachShell(session, stream)
          resolve()
        }
        if (session.command) {
          // exec 模式：pty 参数与 shell 一致，保证 docker exec -it 有终端环境
          client.exec(session.command, { pty: { term: 'xterm-256color', cols: session.cols, rows: session.rows } }, onStream)
        } else {
          client.shell({ term: 'xterm-256color', cols: session.cols, rows: session.rows }, onStream)
        }
      })
    } finally {
      session.opening = false
    }
  }

  /** 连接横幅：灰字显示目标与时间（仅本地展示，不会发到服务器） */
  private emitBanner(terminalId: string, serverId: string): void {
    const cfg = connectionManager.getServerConfig(serverId)
    const time = new Date().toLocaleString('zh-CN')
    this.emit?.('terminal:data', {
      terminalId,
      data: `\x1b[90m── YSTerm 已连接 ${cfg ? `${cfg.host}:${cfg.port}` : ''} · ${time} ──\x1b[0m\r\n`
    })
  }

  /** 摘除并关闭旧通道（先移除监听，避免主动关闭触发 terminal:exit 事件） */
  private detachStream(session: TerminalSession): void {
    const old = session.stream
    session.stream = null
    if (!old) return
    try {
      old.removeAllListeners('data')
      old.removeAllListeners('close')
      old.on('error', () => undefined)
      old.end()
      old.close()
    } catch {
      /* 旧通道可能已断开 */
    }
  }

  /**
   * 给会话挂接 shell 通道（唯一入口）：
   * 若已存在旧 shell（任何路径造成的残留），先解绑并关闭，确保一个会话只有一个活跃通道，
   * 杜绝双通道输出导致的"打一个字母显示两个"。
   */
  private attachShell(session: TerminalSession, stream: ClientChannel): void {
    this.detachStream(session)
    session.stream = stream
    stream
      .on('error', () => undefined)
      .on('data', (chunk: Buffer) => {
        const text = session.decoder.write(chunk)
        // Zmodem 会话激活期间所有字节都是协议数据（数据帧不含起始序列），全部交给协议解析；
        // 平时只盯起始序列（"**"+ZDLE）出现即接管
        if (zmodemService.isActive(session.terminalId) || (text && zmodemService.shouldIntercept(session.terminalId, text))) {
          zmodemService.feed(session.terminalId, chunk, text)
        } else if (text) {
          this.emit?.('terminal:data', { terminalId: session.terminalId, data: text })
        }
      })
      .on('close', () => this.handleStreamClose(session, '会话已结束'))
  }

  /**
   * shell 通道关闭：
   * - 服务器连接仍在（用户敲了 exit）：直接通知渲染进程会话结束
   * - 连接断了：不立刻通知，等连接管理器重连成功后恢复 shell；
   *   若最终放弃重连，connectionManager 会通过 onTerminalExitByConnClose 统一广播
   */
  private handleStreamClose(session: TerminalSession, reason: string): void {
    // 只标记通道死亡，不删除会话记录：重连成功后 restoreSessions 才能找到它重开 shell。
    // （之前删除记录会导致重连后终端变孤儿：打字全部静默丢弃）
    session.stream = null
    // 清理 Zmodem 接管状态，避免残留标志屏蔽后续输入
    zmodemService.reset(session.terminalId)
    const status = connectionManager.getStatus(session.serverId)
    if (status === 'connected') {
      this.emit?.('terminal:exit', { terminalId: session.terminalId, reason })
    }
  }

  /** 连接恢复后重开该服务器所有终端的 shell（保留渲染端 xterm 缓冲与标签） */
  async restoreSessions(serverId: string): Promise<void> {
    const list = [...this.sessions.values()].filter((s) => s.serverId === serverId)
    for (const s of list) {
      // 已有活 shell / 正在自行打开（首次建连路径）直接跳过，防双通道
      if (s.stream || s.opening) continue
      if (this.sessions.get(s.terminalId) !== s) continue
      s.decoder = new StringDecoder('utf8')
      zmodemService.reset(s.terminalId)
      try {
        await this.openShell(s)
        if (this.sessions.get(s.terminalId) !== s) continue
        this.emit?.('terminal:data', { terminalId: s.terminalId, data: '\r\n\x1b[33m[连接已恢复]\x1b[0m\r\n' })
      } catch {
        // 恢复失败交给下次重连
      }
    }
  }

  /** 连接彻底断开时，结束该服务器全部终端会话（由 connectionManager 回调） */
  exitAllOfServer(serverId: string, reason: string): void {
    for (const s of [...this.sessions.values()]) {
      if (s.serverId !== serverId) continue
      this.sessions.delete(s.terminalId)
      this.detachStream(s)
      zmodemService.reset(s.terminalId)
      this.emit?.('terminal:exit', { terminalId: s.terminalId, reason })
    }
  }

  /** 用户输入写入 shell（Zmodem 传输期间屏蔽，避免破坏协议流）；返回是否实际写入 */
  write(req: TerminalInput): boolean {
    const s = this.sessions.get(req.terminalId)
    if (!s?.stream) return false
    if (zmodemService.isActive(req.terminalId)) return false
    s.stream.write(req.data)
    return true
  }

  /**
   * 命令广播：写入终端会话。
   * - 传 sessionIds（分屏同步输入）：只发列出的会话
   * - 否则广播到 serverId 的全部终端会话（同服务器批量运维场景）
   * 返回实际写入的会话数。
   */
  broadcast(req: TerminalBroadcastRequest): number {
    let n = 0
    // 分屏同步（sessionIds 传入）：只发列出的会话；否则广播到该服务器全部终端会话
    const targets = req.sessionIds ? new Set(req.sessionIds) : null
    for (const s of this.sessions.values()) {
      if (!s.stream) continue
      if (targets && !targets.has(s.terminalId)) continue
      if (!targets && s.serverId !== req.serverId) continue
      if (zmodemService.isActive(s.terminalId)) continue
      s.stream.write(req.data)
      n++
    }
    return n
  }

  /** 终端尺寸变化 */
  resize(req: TerminalResize): void {
    const s = this.sessions.get(req.terminalId)
    if (!s?.stream) return
    s.cols = req.cols
    s.rows = req.rows
    s.stream.setWindow(req.rows, req.cols, 512, 512)
  }

  /** 关闭终端会话（关闭标签页时调用；不触发 terminal:exit 事件） */
  close(terminalId: string): void {
    const s = this.sessions.get(terminalId)
    if (!s) return
    zmodemService.reset(terminalId)
    this.sessions.delete(terminalId)
    this.detachStream(s)
  }

  /** 供 zmodem 服务取 shell 通道写协议数据 */
  getStream(terminalId: string): ClientChannel | null {
    return this.sessions.get(terminalId)?.stream ?? null
  }

  /** 是否存在指定终端会话 */
  has(terminalId: string): boolean {
    return this.sessions.has(terminalId)
  }
}

export const terminalService = new TerminalService()
