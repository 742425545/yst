import { createWriteStream, createReadStream, statSync, existsSync, type WriteStream, type ReadStream } from 'fs'
import { basename, join } from 'path'
import type { ClientChannel } from 'ssh2'
import type { ZmodemActionRequest, ZmodemSendRequest } from '@shared/types'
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
}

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
        sendReadStream: null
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
  shouldIntercept(terminalId: string, text: string): boolean {
    return text.includes('**\x18')
  }

  /** Zmodem 接管开始：吃掉自起始序列起的原始字节（含起始序列之前的正常输出） */
  feed(terminalId: string, chunk: Buffer, decodedText: string): void {
    const s = this.state(terminalId)
    if (!s.sentry) {
      // 首次接管：把起始序列之前的文本按正常终端输出发回渲染进程
      const idx = decodedText.indexOf('**\x18')
      const before = decodedText.slice(0, idx)
      if (before) this.emit?.('terminal:data', { terminalId, data: before })
      s.sentry = this.createSentry(terminalId)
    }
    try {
      s.sentry.consume(chunk)
    } catch (e) {
      // 协议解析异常时放弃接管，回到普通终端模式
      console.error('zmodem 解析异常', e)
      this.reset(terminalId)
      this.emit?.('zmodem:end', { terminalId, ok: false, error: String(e) })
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
        s.detection = detection
        // 我方角色：对端 rz（等我们发文件）=> send；对端 sz（给我们发文件）=> recv。
        // zmodem.js 的 Detection 没有 session_type 字段，运行时要用 get_session_role()
        s.mode = detection.get_session_role() === 'send' ? 'send' : 'recv'
        this.emit?.('zmodem:start', {
          terminalId,
          mode: s.mode
        })
        // 我方接收（对端 sz）：直接确认并自动接收，无需用户选文件
        if (s.mode === 'recv') {
          const session = detection.confirm()
          this.wireReceiveSession(s, session)
          void session.start?.()
        }
        // 我方发送（对端 rz）：等渲染进程 zmodem:send 传文件路径
      },
      on_retract: () => {
        s.detection = null
        this.cleanup(s)
        this.emit?.('zmodem:end', { terminalId, ok: false, error: 'ZMODEM 检测已撤销' })
      },
      sender: (octets) => {
        // 协议字节写入 ssh shell 通道
        const stream = this.getStream?.(terminalId)
        if (!stream) return
        const buf = Buffer.from(octets)
        const okToWrite = stream.write(buf)
        // 背压：通道拥塞时暂停本地文件读取，drain 后恢复
        if (!okToWrite && s.sendReadStream) s.sendReadStream.pause()
        stream.once('drain', () => s.sendReadStream?.resume())
      }
    })
  }

  /** 接收会话（对端 sz）：报价自动落盘到默认下载目录 */
  private wireReceiveSession(s: ZmodemState, session: ZmodemSession): void {
    s.session = session
    session.on('offer', (offer: ZmodemOffer) => {
      void this.acceptOffer(s, offer)
    })
    session.on('session_end', () => {
      this.finishReceive(s)
      this.emit?.('zmodem:end', { terminalId: s.terminalId, ok: true })
      // 会话正常结束：清掉接管状态，终端恢复直通（否则 isActive 恒真，键盘输入被静默丢弃）
      this.cleanup(s)
    })
  }

  /** 接收一个文件报价：重名加序号写盘，on_input 流式写入 */
  private async acceptOffer(s: ZmodemState, offer: ZmodemOffer): Promise<void> {
    const details = offer.get_details()
    const safeName = basename(details.name || 'zmodem-file')
    const dir = configStore.getAll().settings.downloadDir
    let dest = join(dir, safeName)
    let seq = 1
    while (existsSync(dest)) {
      const dot = safeName.lastIndexOf('.')
      const stem = dot > 0 ? safeName.slice(0, dot) : safeName
      const ext = dot > 0 ? safeName.slice(dot) : ''
      dest = join(dir, `${stem}(${seq++})${ext}`)
    }
    s.recvFileName = safeName
    s.recvTotal = details.size
    s.recvTransferred = 0
    s.recvStream = createWriteStream(dest)
    // 下载目录不可写/磁盘满等写盘错误没有监听会成为主进程未捕获异常
    s.recvStream.on('error', (e: Error) => {
      s.recvStream?.destroy()
      s.recvStream = null
      try {
        offer.abort?.()
      } catch {
        /* 会话可能已结束 */
      }
      this.emit?.('zmodem:end', { terminalId: s.terminalId, ok: false, error: `写盘失败（${dest}）：${e.message}` })
    })
    try {
      await offer.accept({
        on_input: (payload) => {
          s.recvStream?.write(Buffer.from(payload))
          s.recvTransferred += payload.length
          this.emit?.('zmodem:progress', {
            terminalId: s.terminalId,
            fileName: safeName,
            transferred: s.recvTransferred,
            total: s.recvTotal
          })
        }
      })
      this.finishReceive(s)
    } catch (e) {
      s.recvStream?.destroy()
      s.recvStream = null
      this.emit?.('zmodem:end', { terminalId: s.terminalId, ok: false, error: `接收 ${safeName} 失败：${String(e)}` })
    }
  }

  /** 结束接收：关闭写盘流 */
  private finishReceive(s: ZmodemState): void {
    if (s.recvStream) {
      s.recvStream.end()
      s.recvStream = null
    }
  }

  /** 渲染进程：用户选好文件，开始 Zmodem 发送（对端 rz） */
  async sendFiles(req: ZmodemSendRequest): Promise<void> {
    const s = this.state(req.terminalId)
    if (!s.detection || s.mode !== 'send') throw new Error('当前没有待发送的 Zmodem 会话')
    const detection = s.detection
    s.detection = null
    const session = detection.confirm()
    s.session = session
    // 结果统一由下面的 try/catch 推送一次（session_end 也推会变成"完成 + 失败"两条提示）
    try {
      for (const p of req.filePaths) {
        await this.sendOneFile(s, session, p)
      }
      await session.close?.()
    } catch (e) {
      try {
        session.abort()
      } catch {
        /* 会话可能已结束 */
      }
      this.emit?.('zmodem:end', { terminalId: s.terminalId, ok: false, error: String(e) })
    } finally {
      s.sendReadStream = null
      // 发送结束清掉接管状态（含 sentry），终端恢复直通
      this.cleanup(s)
    }
  }

  /** 流式发送单个本地文件（带背压控制） */
  private async sendOneFile(s: ZmodemState, session: ZmodemSession, filePath: string): Promise<void> {
    if (!session.send_offer) throw new Error('zmodem 会话不支持发送')
    const st = statSync(filePath)
    const name = basename(filePath)
    // 报价被对端接受后拿到传输句柄
    const transfer: ZmodemTransfer = await session.send_offer({
      name,
      size: st.size,
      mtime: Math.floor(st.mtimeMs / 1000)
    })
    let transferred = 0
    await new Promise<void>((resolve, reject) => {
      const rs = createReadStream(filePath, { highWaterMark: 32 * 1024 })
      s.sendReadStream = rs
      rs.on('data', (chunk: Buffer) => {
        transfer.send(chunk)
        transferred += chunk.length
        this.emit?.('zmodem:progress', {
          terminalId: s.terminalId,
          fileName: name,
          transferred,
          total: st.size
        })
      })
      rs.on('error', reject)
      rs.on('end', resolve)
    })
    s.sendReadStream = null
    await transfer.end()
  }

  /** 用户操作：接受/拒绝/取消 */
  action(req: ZmodemActionRequest): void {
    const s = this.state(req.terminalId)
    if (req.action === 'refuse' && s.detection) {
      s.detection.deny()
      s.detection = null
      this.cleanup(s)
      this.emit?.('zmodem:end', { terminalId: req.terminalId, ok: false, error: '已拒绝' })
      return
    }
    if (req.action === 'cancel') {
      if (s.session) {
        try {
          s.session.abort()
        } catch {
          /* 忽略 */
        }
      }
      if (s.detection) {
        s.detection.deny()
        s.detection = null
      }
      this.finishReceive(s)
      this.cleanup(s)
      this.emit?.('zmodem:end', { terminalId: req.terminalId, ok: false, error: '已取消' })
    }
  }

  /** 清理该终端的 Zmodem 接管状态（回到普通终端直通模式） */
  reset(terminalId: string): void {
    const s = this.states.get(terminalId)
    if (!s) return
    this.finishReceive(s)
    if (s.sendReadStream) {
      s.sendReadStream.destroy()
      s.sendReadStream = null
    }
    this.cleanup(s)
  }

  private cleanup(s: ZmodemState): void {
    s.sentry = null
    s.session = null
    s.detection = null
    s.mode = null
    this.states.delete(s.terminalId)
  }
}

export const zmodemService = new ZmodemService()
