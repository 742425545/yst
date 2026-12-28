import { createWriteStream, createReadStream, statSync, existsSync, type WriteStream, type ReadStream } from 'fs'
import { basename, join } from 'path'
import type { ClientChannel } from 'ssh2'
import type { ZmodemActionRequest, ZmodemSendRequest } from '@shared/types'
import { sanitizeDownloadName } from '@shared/path-utils'
import { Sentry, type ZmodemDetection, type ZmodemSession, type ZmodemSentry, type ZmodemTransfer, type ZmodemOffer } from 'zmodem.js'
import { configStore } from '../store/config-store'

/** 一个终端上的 Zmodem 上下文 */
interface ZmodemState {
  terminalId: string
  /** 字节哨兵：负责协议检测与后续字节路由 */
  sentry: ZmodemSentry | null
  /** 已确认的会话（发送/接收） */
  session: ZmodemSession | null
  /** 尚未确认的检测（等待渲染进程选文件/确认） */
  detection: ZmodemDetection | null
  /** 当前模式：send=我方发文件(rz)，recv=我方收文件(sz) */
  mode: 'send' | 'recv' | null
  /** 接收时写盘的流与进度 */
  recvStream: WriteStream | null
  recvFileName: string
  recvTransferred: number
  recvTotal: number
  /** 发送时的当前文件读流（用于背压暂停/恢复） */
  sendReadStream: ReadStream | null
  /** 本次接管是否已结束（防止重复推 zmodem:end / 并发回调继续写状态） */
  ended: boolean
  /** 上次接收进度推送时间（节流用） */
  lastProgressEmit: number
  /** 检测阶段的兜底定时器：长时间未确认是合法 ZMODEM 就放弃接管，避免键盘输入被永久丢弃 */
  detectTimer: NodeJS.Timeout | null
}

/** 检测阶段最长等待时间（毫秒） */
const DETECT_TIMEOUT_MS = 3000

/**
 * Zmodem (rz/sz) 服务：
 * - 终端流中检测到 ZMODEM 起始序列后接管字节流
 * - 对端 rz（我方发送）：通知渲染进程选文件，逐文件流式发送
 * - 对端 sz（我方接收）：自动接收落到默认下载目录（重名自动加序号）
 */
class ZmodemService {
  private readonly states = new Map<string, ZmodemState>()
  /** 事件推送与 shell 通道获取（ipc 层注入） */
  emit: ((topic: string, payload: unknown) => void) | null = null
  getStream: ((terminalId: string) => ClientChannel | null) | null = null

  private state(terminalId: string): ZmodemState {
    let s = this.states.get(terminalId)
    if (!s) {
      s = {
        terminalId,
        sentry: null,
        session: null,
        detection: null,
        mode: null,
        recvStream: null,
        recvFileName: '',
        recvTransferred: 0,
        recvTotal: 0,
        sendReadStream: null,
        ended: false,
        lastProgressEmit: 0,
        detectTimer: null
      }
      this.states.set(terminalId, s)
    }
    return s
  }

  /** 终端服务询问：该终端是否处于 Zmodem 接管状态 */
  isActive(terminalId: string): boolean {
    const s = this.states.get(terminalId)
    return !!s && (!!s.sentry || !!s.detection || !!s.session)
  }

  /**
   * 终端服务询问：本块解码文本是否含 Zmodem 起始序列（"**"+ZDLE）。
   * 命中后终端服务会把原始字节交给 feed() 处理。
   */
  shouldIntercept(_terminalId: string, text: string): boolean {
    return text.includes('**\x18')
  }

  /** Zmodem 接管开始：消耗原始字节（起始序列前的普通输出由 Sentry 原样转回终端） */
  feed(terminalId: string, chunk: Buffer, _decodedText: string): void {
    const s = this.state(terminalId)
    if (!s.sentry) {
      s.sentry = this.createSentry(terminalId)
      // 误检测兜底：一段时间内没确认出合法 ZMODEM 会话就放弃接管，恢复终端输入
      s.detectTimer = setTimeout(() => {
        s.detectTimer = null
        if (this.states.get(terminalId) !== s) return
        if (!s.detection && !s.session) {
          this.cleanup(s)
        }
      }, DETECT_TIMEOUT_MS)
    }
    try {
      s.sentry.consume(chunk)
    } catch (e) {
      // 协议解析异常时放弃接管，回到普通终端模式
      console.error('zmodem 解析异常', e)
      this.finishOnce(s, false, String(e))
    }
  }

  /** 创建字节哨兵并接好回调 */
  private createSentry(terminalId: string): ZmodemSentry {
    const s = this.state(terminalId)
    return new Sentry({
      to_terminal: (octets) => {
        // 协议外字节（含会话结束后的残留输出）转给终端显示
        const text = Buffer.from(octets).toString('utf8')
        if (text) this.emit?.('terminal:data', { terminalId, data: text })
      },
      on_detect: (detection) => {
        if (s.ended) return
        s.detection = detection
        this.clearDetectTimer(s)
        // 我方角色：对端 rz（等我们发文件）=> send；对端 sz（给我们发文件）=> recv。
        // zmodem.js 的 Detection 没有 session_type 字段，运行时要用 get_session_role()
        s.mode = detection.get_session_role() === 'send' ? 'send' : 'recv'
        this.emit?.('zmodem:start', { terminalId, mode: s.mode })
        // 我方接收（对端 sz）：直接确认并自动接收，无需用户选文件
        if (s.mode === 'recv') {
          try {
            const session = detection.confirm()
            s.detection = null
            this.wireReceiveSession(s, session)
            void session.start?.()
          } catch (e) {
            this.finishOnce(s, false, String(e))
          }
        }
        // 我方发送（对端 rz）：等渲染进程 zmodem:send 传文件路径
      },
      on_retract: () => {
        s.detection = null
        if (!s.ended) this.finishOnce(s, false, 'ZMODEM 检测已撤销')
      },
      sender: (octets) => {
        // 协议字节写入 ssh shell 通道
        const stream = this.getStream?.(terminalId)
        if (!stream) return
        const buf = Buffer.from(octets)
        const okToWrite = stream.write(buf)
        // 背压：通道拥塞时暂停本地文件读取，drain 后恢复
        if (!okToWrite && s.sendReadStream) s.sendReadStream.pause()
        stream.once('drain', () => {
          if (!s.ended) s.sendReadStream?.resume()
        })
      }
    })
  }

  /** 接收会话（对端 sz）：报价自动落盘到默认下载目录 */
  private wireReceiveSession(s: ZmodemState, session: ZmodemSession): void {
    s.session = session
    session.on('offer', (offer: ZmodemOffer) => {
      if (s.ended) return
      void this.acceptOffer(s, offer)
    })
    session.on('session_end', () => {
      if (!s.ended) this.finishOnce(s, true)
    })
  }

  /** 接收一个文件报价：重名加序号写盘，on_input 流式写入 */
  private async acceptOffer(s: ZmodemState, offer: ZmodemOffer): Promise<void> {
    if (s.ended) return
    const details = offer.get_details()
    const safeName = sanitizeDownloadName(basename(details.name || '')) || `zmodem-${Date.now()}.bin`
    const dir = configStore.getAll().settings.downloadDir
    const dest = this.uniqueDest(dir, safeName)
    s.recvFileName = safeName
    s.recvTotal = details.size
    s.recvTransferred = 0
    s.lastProgressEmit = 0
    const stream = createWriteStream(dest)
    s.recvStream = stream
    // 下载目录不可写/磁盘满等写盘错误没有监听会成为主进程未捕获异常
    stream.on('error', (e: Error) => {
      if (s.recvStream === stream) s.recvStream = null
      try {
        stream.destroy()
      } catch {
        /* ignore */
      }
      try {
        s.session?.abort()
      } catch {
        /* 会话可能已结束 */
      }
      this.finishOnce(s, false, `写盘失败（${dest}）：${e.message}`)
    })
    try {
      await offer.accept({
        on_input: (payload) => {
          if (s.ended) return
          const st = s.recvStream
          if (!st) return
          st.write(Buffer.from(payload))
          s.recvTransferred += payload.length
          const now = Date.now()
          if (now - s.lastProgressEmit >= 100 || s.recvTransferred >= s.recvTotal) {
            s.lastProgressEmit = now
            this.emit?.('zmodem:progress', {
              terminalId: s.terminalId,
              fileName: safeName,
              transferred: s.recvTransferred,
              total: s.recvTotal
            })
          }
        }
      })
      if (!s.ended) this.finishReceive(s)
    } catch (e) {
      try {
        s.session?.abort()
      } catch {
        /* 会话可能已结束 */
      }
      this.finishOnce(s, false, `接收 ${safeName} 失败：${String(e)}`)
    }
  }

  /** 结束接收：关闭写盘流 */
  private finishReceive(s: ZmodemState): void {
    if (s.recvStream) {
      s.recvStream.end()
      s.recvStream = null
    }
  }

  /** 重名自动加序号 (1) (2) … */
  private uniqueDest(dir: string, name: string): string {
    let dest = join(dir, name)
    let seq = 1
    const dot = name.lastIndexOf('.')
    const stem = dot > 0 ? name.slice(0, dot) : name
    const ext = dot > 0 ? name.slice(dot) : ''
    while (existsSync(dest)) {
      dest = join(dir, `${stem}(${seq++})${ext}`)
    }
    return dest
  }

  /** 渲染进程：用户选好文件，开始 Zmodem 发送（对端 rz） */
  async sendFiles(req: ZmodemSendRequest): Promise<void> {
    const s = this.state(req.terminalId)
    if (!s.detection || s.mode !== 'send') throw new Error('当前没有待发送的 Zmodem 会话')
    const detection = s.detection
    s.detection = null
    this.clearDetectTimer(s)
    let session: ZmodemSession
    try {
      session = detection.confirm()
    } catch (e) {
      this.finishOnce(s, false, String(e))
      return
    }
    s.session = session
    try {
      for (const p of req.filePaths) {
        if (s.ended) break
        await this.sendOneFile(s, session, p)
      }
      if (!s.ended) {
        await session.close?.()
        this.finishOnce(s, true)
      }
    } catch (e) {
      try {
        session.abort()
      } catch {
        /* 会话可能已结束 */
      }
      if (!s.ended) this.finishOnce(s, false, e instanceof Error ? e.message : String(e))
    }
  }

  /** 流式发送单个本地文件（带背压控制）；对端 ZSKIP 时跳过该文件 */
  private async sendOneFile(s: ZmodemState, session: ZmodemSession, filePath: string): Promise<void> {
    if (!session.send_offer) throw new Error('zmodem 会话不支持发送')
    const st = statSync(filePath)
    const name = basename(filePath)
    // 对端拒收本文件（ZSKIP）时 send_offer resolve undefined：跳过继续下一个文件
    const transfer: ZmodemTransfer | undefined = await session.send_offer({
      name,
      size: st.size,
      mtime: Math.floor(st.mtimeMs / 1000)
    })
    if (!transfer) return
    let transferred = 0
    let lastEmit = 0
    const rs = createReadStream(filePath, { highWaterMark: 32 * 1024 })
    s.sendReadStream = rs
    try {
      for await (const chunk of rs) {
        if (s.ended) throw new Error('已取消')
        const buf = chunk as Buffer
        transfer.send(buf)
        transferred += buf.length
        const now = Date.now()
        if (now - lastEmit >= 100 || transferred >= st.size) {
          lastEmit = now
          this.emit?.('zmodem:progress', {
            terminalId: s.terminalId,
            fileName: name,
            transferred,
            total: st.size
          })
        }
      }
      if (s.ended) throw new Error('已取消')
      await transfer.end()
    } finally {
      if (s.sendReadStream === rs) s.sendReadStream = null
      try {
        rs.destroy()
      } catch {
        /* ignore */
      }
    }
  }

  /** 用户操作：接受/拒绝/取消 */
  action(req: ZmodemActionRequest): void {
    const s = this.states.get(req.terminalId)
    if (req.action === 'refuse') {
      const cur = s ?? this.state(req.terminalId)
      if (cur.detection) {
        try {
          cur.detection.deny()
        } catch {
          /* ignore */
        }
        cur.detection = null
      }
      this.finishOnce(cur, false, '已拒绝')
      return
    }
    if (req.action === 'cancel') {
      const cur = s ?? this.state(req.terminalId)
      if (cur.ended) return
      try {
        cur.session?.abort()
      } catch {
        /* 忽略 */
      }
      if (cur.detection) {
        try {
          cur.detection.deny()
        } catch {
          /* ignore */
        }
        cur.detection = null
      }
      if (cur.sendReadStream) {
        try {
          cur.sendReadStream.destroy()
        } catch {
          /* ignore */
        }
        cur.sendReadStream = null
      }
      this.finishOnce(cur, false, '已取消')
    }
  }

  /** 清理该终端的 Zmodem 接管状态（回到普通终端直通模式） */
  reset(terminalId: string): void {
    const s = this.states.get(terminalId)
    if (!s) return
    s.ended = true
    this.finishReceive(s)
    if (s.sendReadStream) {
      try {
        s.sendReadStream.destroy()
      } catch {
        /* ignore */
      }
      s.sendReadStream = null
    }
    this.cleanup(s)
  }

  /** 统一结束一次 Zmodem 接管（只推一次 zmodem:end 并清理状态） */
  private finishOnce(s: ZmodemState, ok: boolean, error?: string): void {
    if (s.ended) return
    s.ended = true
    this.finishReceive(s)
    if (s.sendReadStream) {
      try {
        s.sendReadStream.destroy()
      } catch {
        /* ignore */
      }
      s.sendReadStream = null
    }
    this.cleanup(s)
    this.emit?.('zmodem:end', { terminalId: s.terminalId, ok, error })
  }

  private clearDetectTimer(s: ZmodemState): void {
    if (s.detectTimer) {
      clearTimeout(s.detectTimer)
      s.detectTimer = null
    }
  }

  private cleanup(s: ZmodemState): void {
    this.clearDetectTimer(s)
    s.sentry = null
    s.session = null
    s.detection = null
    s.mode = null
    if (this.states.get(s.terminalId) === s) this.states.delete(s.terminalId)
  }
}

export const zmodemService = new ZmodemService()
