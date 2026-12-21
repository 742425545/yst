import { StringDecoder } from 'string_decoder'
import type { ClientChannel } from 'ssh2'
import type { LogSessionRequest, LogTailRequest } from '@shared/types'
import { connectionManager } from './connection-manager'

/** 一个日志跟踪会话（对应一条 exec 通道上跑的 tail -F） */
interface LogSession {
  sessionId: string
  serverId: string
  path: string
  headLines: number
  stream: ClientChannel | null
  /** UTF-8 跨 chunk 解码器 */
  decoder: StringDecoder
  /** 用户主动停止中（此时通道关闭不再推 exit 事件） */
  stopping: boolean
  /** 通道退出码（stderr 诊断用） */
  exitCode: number | null
  /** 通道 stderr 累积（tail 文件不存在/无权限时唯一的线索） */
  stderr: string
}

/**
 * 日志跟踪服务：exec 通道跑 `tail -n N -F -- 路径`，增量推渲染进程。
 * - 暂停用 exec 流的 pause()：SSH 窗口背压会把 tail 顶在服务器侧，零丢数据
 * - 断线重连后自动重跑 tail（restoreSessions），重连放弃才广播 exit
 */
class LogService {
  /** sessionId -> 会话 */
  private readonly sessions = new Map<string, LogSession>()
  /** 事件推送（ipc 层注入） */
  emit: ((topic: string, payload: unknown) => void) | null = null

  /** 开启（或重开）一个跟踪会话 */
  async start(req: LogTailRequest): Promise<void> {
    const head = Math.max(0, Math.min(1000, Math.floor(req.headLines)))
    const client = await connectionManager.ensure(req.serverId)
    await new Promise<void>((resolve, reject) => {
      client.exec(`tail -n ${head} -F -- ${shellQuote(req.path)}`, (err, stream) => {
        if (err) {
          reject(err)
          return
        }
        const session: LogSession = {
          sessionId: req.sessionId,
          serverId: req.serverId,
          path: req.path,
          headLines: head,
          stream,
          decoder: new StringDecoder('utf8'),
          stopping: false,
          exitCode: null,
          stderr: ''
        }
        // 同 id 旧会话先静默关闭（重开路径，不能误发 exit 事件）
        const old = this.sessions.get(req.sessionId)
        if (old) {
          old.stopping = true
          try {
            old.stream?.close()
          } catch {
            /* 旧通道可能已断开 */
          }
        }
        this.sessions.set(req.sessionId, session)
        stream
          .on('data', (chunk: Buffer) => {
            const text = session.decoder.write(chunk)
            if (text) this.emit?.('logs:data', { sessionId: session.sessionId, data: text })
          })
          .on('exit', (code: number | null) => {
            session.exitCode = code
          })
          .on('close', () => this.handleClose(session))
        // 客户端模式下 stderr 是独立子流，必须监听子流本体（channel.on('stderr') 是服务端 API，收不到）
        stream.stderr?.on('data', (chunk: Buffer) => {
          session.stderr += chunk.toString('utf8')
        })
        resolve()
      })
    })
  }

  /** 通道关闭：用户主动停止不推事件；tail 自身异常退出带 stderr 诊断 */
  private handleClose(session: LogSession): void {
    // 只置空通道，不删会话记录：连接断开时等重连成功 restoreSessions 重跑
    session.stream = null
    if (session.stopping) return
    const status = connectionManager.getStatus(session.serverId)
    // 连接还在而通道死了：tail 本身退出（文件被删后 -F 也可能因权限等问题放弃）
    if (status === 'connected') {
      this.sessions.delete(session.sessionId)
      const reason =
        session.exitCode === 0
          ? 'tail 已退出'
          : `tail 异常退出（${session.stderr.trim() || `exit ${session.exitCode ?? '?'}`}）`
      this.emit?.('logs:exit', { sessionId: session.sessionId, reason })
    }
    // 连接断了：保留记录等恢复；放弃重连时 exitAllOfServer 统一收尾
  }

  /** 连接恢复后重开该服务器全部跟踪会话（tail 不跨断线存活，重跑即恢复） */
  async restoreSessions(serverId: string): Promise<void> {
    for (const s of [...this.sessions.values()]) {
      if (s.serverId !== serverId) continue
      // 还有活通道的（重连前手动重开过）跳过，防双通道
      if (s.stream) continue
      try {
        await this.start({
          serverId: s.serverId,
          sessionId: s.sessionId,
          path: s.path,
          headLines: s.headLines
        })
        this.emit?.('logs:data', { sessionId: s.sessionId, data: '\n[连接已恢复，重新跟踪]\n' })
      } catch {
        // 恢复失败交给下次重连
      }
    }
  }

  /** 连接彻底断开时结束该服务器全部跟踪会话（由 connectionManager 回调） */
  exitAllOfServer(serverId: string, reason: string): void {
    for (const s of [...this.sessions.values()]) {
      if (s.serverId !== serverId) continue
      this.sessions.delete(s.sessionId)
      this.emit?.('logs:exit', { sessionId: s.sessionId, reason })
    }
  }

  /** 停止并移除会话（视图关闭时调用） */
  stop(req: LogSessionRequest): void {
    const s = this.sessions.get(req.sessionId)
    if (!s) return
    s.stopping = true
    this.sessions.delete(req.sessionId)
    try {
      s.stream?.end()
      s.stream?.close()
    } catch {
      /* 通道可能已断开 */
    }
  }

  /** 暂停：背压停读，服务器侧 tail 随之挂起 */
  pause(req: LogSessionRequest): void {
    this.sessions.get(req.sessionId)?.stream?.pause()
  }

  /** 恢复：补读积压数据继续推送 */
  resume(req: LogSessionRequest): void {
    this.sessions.get(req.sessionId)?.stream?.resume()
  }
}

/** 单引号包裹路径（路径里的单引号用 '\'' 转义） */
function shellQuote(path: string): string {
  return `'${path.replace(/'/g, "'\\''")}'`
}

export const logService = new LogService()
