import { Client } from 'ssh2'
import type { Channel } from 'ssh2'
import { readFileSync } from 'fs'
import type { ConnStatus, ServerConfig } from '@shared/types'
import { configStore } from '../store/config-store'
import { credentialStore } from '../store/credential-store'
import { hostKeyStore } from '../store/host-key-store'

/** 连接生命周期事件（供各 service 感知断线/重连，做通道恢复或清理） */
export interface ConnectionEvents {
  /** 连接成功（含重连成功） */
  onConnected: (serverId: string) => void
  /** 连接断开（重连放弃/手动断开时触发） */
  onDisconnected: (serverId: string) => void
}

/** 等待连接结果的 deferred（连接被取消/替换时也要结算，避免调用方永久挂起） */
interface PendingConnect {
  promise: Promise<void>
  resolve: () => void
  reject: (err: Error) => void
  settled: boolean
}

/** 一台服务器的托管连接 */
interface ManagedConnection {
  serverId: string
  client: Client | null
  /** 跳板链中间客户端（链序排列；断开时与目标一并清理） */
  jumpClients: Client[]
  status: ConnStatus
  /** 最近一次错误信息（推送渲染进程展示） */
  lastError?: string
  /** 手动断开标记：手动断开后不再自动重连 */
  manualClose: boolean
  /** 计划中的自动重连定时器 */
  reconnectTimer: NodeJS.Timeout | null
  /** 当前重连已尝试次数 */
  reconnectAttempts: number
  /** 是否有用户主动发起的连接（标签页/手动连接）；后台服务持有的连接结束后自动断开 */
  userOwned: boolean
  /** 本次建连的等待句柄（连接建立/失败/取消时统一结算） */
  pending: PendingConnect | null
}

/** 跳板链目标机（最后一跳）需要的最小字段：跳板引用 + 打洞地址 */
type ChainTarget = Pick<ServerConfig, 'jumpServerId' | 'host' | 'port'>

/** 创建 deferred（附带内部 catch 防止无人等待时 unhandled rejection） */
function createPending(): PendingConnect {
  let resolve!: () => void
  let reject!: (err: Error) => void
  const promise = new Promise<void>((res, rej) => {
    resolve = res
    reject = rej
  })
  promise.catch(() => undefined)
  return { promise, resolve, reject, settled: false }
}

/** 主机密钥校验失败时把底层报错替换成可读提示 */
function friendlyHostKeyError(err: Error, host: string, port: number): Error {
  if (/host denied|verification failed|host key/i.test(err.message)) {
    const detail = hostKeyStore.takeError(host, port)
    if (detail) return new Error(detail)
  }
  return err
}

/**
 * SSH 连接池：每台服务器一条 ssh2 Client，终端/SFTP/监控/隧道复用多通道。
 * 连接生命周期：渲染进程打开第一个标签时 connect，关闭最后一个标签或手动断开时 disconnect。
 * 断线后按指数退避自动重连（非手动断开且开启了自动重连）。
 */
class ConnectionManager {
  private readonly connections = new Map<string, ManagedConnection>()
  private readonly listeners: Partial<ConnectionEvents> = {}
  /** 后台工作（部署/隧道/传输）的连接持有计数：持有期间 disconnect 延迟到释放 */
  private readonly holds = new Map<string, number>()
  /** 持有期间收到断开请求的服务器（最后一个持有释放时补执行断开） */
  private readonly pendingDisconnect = new Set<string>()
  /** 状态变化回调（由 ipc 层注入，用于推送渲染进程） */
  onStatusChange: ((serverId: string, status: ConnStatus, error?: string) => void) | null = null

  /** 注册连接生命周期监听（在服务初始化时调用一次） */
  registerListeners(events: Partial<ConnectionEvents>): void {
    Object.assign(this.listeners, events)
  }

  /** 获取服务器配置，找不到抛错 */
  private getConfig(serverId: string): ServerConfig {
    const cfg = configStore.getAll().servers.find((s) => s.id === serverId)
    if (!cfg) throw new Error('服务器配置不存在')
    return cfg
  }

  /** 查询服务器配置（不抛错，供展示用） */
  getServerConfig(serverId: string): ServerConfig | undefined {
    return configStore.getAll().servers.find((s) => s.id === serverId)
  }

  /** 组装 ssh2 连接参数（解密凭据、读私钥、挂主机密钥校验） */
  private buildConnectConfig(cfg: ServerConfig): Record<string, unknown> {
    const settings = configStore.getAll().settings
    const base: Record<string, unknown> = {
      host: cfg.host,
      port: cfg.port,
      username: cfg.username,
      readyTimeout: 15000,
      keepaliveInterval: settings.keepaliveInterval > 0 ? settings.keepaliveInterval * 1000 : 0,
      // 两次无响应即判定断开（锁屏/休眠回来后 1 分钟内触发重连，而不是一直半开挂着）
      keepaliveCountMax: 2,
      // 主机密钥校验（TOFU：首次记录，变化拒绝），防中间人窃取凭据
      hostVerifier: (key: Buffer | string): boolean => hostKeyStore.verify(cfg.host, cfg.port, key)
    }
    if (cfg.authMethod === 'privateKey' && cfg.privateKeyPath) {
      try {
        base.privateKey = readFileSync(cfg.privateKeyPath)
      } catch (e) {
        throw new Error(`读取私钥失败（${cfg.privateKeyPath}）：${e instanceof Error ? e.message : String(e)}`)
      }
      const passphrase = credentialStore.decrypt(cfg.encryptedPassphrase)
      if (passphrase) base.passphrase = passphrase
    } else {
      base.password = credentialStore.decrypt(cfg.encryptedPassword)
    }
    return base
  }

  /** 跳板链最大级数（防误配成环/过深） */
  private static readonly MAX_JUMPS = 5

  /**
   * 解析跳板链：沿 jumpServerId 逐级上溯，返回中间跳板（链序）与目标。
   * 跳板已被删除、链成环或超过最大级数时抛错。
   */
  private resolveJumpChain(target: ChainTarget): { jumpCfgs: ServerConfig[]; target: ChainTarget } {
    const jumpCfgs: ServerConfig[] = []
    const seen = new Set<string>()
    let jumpId = target.jumpServerId
    while (jumpId) {
      if (seen.has(jumpId)) throw new Error('跳板机配置成环，请检查相关服务器的跳板设置')
      if (jumpCfgs.length >= ConnectionManager.MAX_JUMPS) {
        throw new Error(`跳板级数超过 ${ConnectionManager.MAX_JUMPS} 级上限`)
      }
      seen.add(jumpId)
      const jump = configStore.getAll().servers.find((s) => s.id === jumpId)
      if (!jump) throw new Error('跳板机配置不存在（可能已被删除），请重新设置')
      jumpCfgs.unshift(jump)
      jumpId = jump.jumpServerId
    }
    return { jumpCfgs, target }
  }

  /** 建立一跳 SSH 连接：ready 即 resolve；error 或握手完成前连接被关闭（对端限流/拒服务等）即 reject */
  private connectOne(client: Client, opts: Record<string, unknown>, sock?: Channel): Promise<void> {
    return new Promise((resolve, reject) => {
      const onReady = (): void => {
        unbind()
        resolve()
      }
      const onError = (err: Error): void => {
        unbind()
        reject(err)
      }
      // 对端在握手完成前关闭不一定伴随 error 事件，必须兜住 close/end，否则 connect() 永久挂起
      const onClose = (): void => {
        unbind()
        reject(new Error('连接在握手完成前被关闭（服务器限流或拒绝服务）'))
      }
      const unbind = (): void => {
        client.removeListener('ready', onReady)
        client.removeListener('error', onError)
        client.removeListener('close', onClose)
        client.removeListener('end', onClose)
      }
      client.once('ready', onReady)
      client.once('error', onError)
      client.once('close', onClose)
      client.once('end', onClose)
      client.connect({ ...opts, ...(sock ? { sock } : {}) } as never)
    })
  }

  /** 通过已连接的 client 打一个到 host:port 的 TCP 通道（direct-tcpip，带超时） */
  private forwardTo(client: Client, host: string, port: number): Promise<Channel> {
    return new Promise((resolve, reject) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        reject(new Error(`建立到 ${host}:${port} 的跳板通道超时`))
      }, 10000)
      try {
        client.forwardOut('127.0.0.1', 0, host, port, (err, stream) => {
          if (settled) {
            try {
              stream?.close()
            } catch {
              /* ignore */
            }
            return
          }
          settled = true
          clearTimeout(timer)
          if (err || !stream) reject(err ?? new Error('跳板通道建立失败'))
          else resolve(stream)
        })
      } catch (e) {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(e instanceof Error ? e : new Error(String(e)))
      }
    })
  }

  /**
   * 建立到目标的完整连接（含跳板链，等价 ssh -J j1,j2 target）：
   * 逐跳 forwardOut 打洞，最后一跳落在 targetClient 上。
   * 目标参数由调用方组装（连接池用密文解密，测试连接用表单明文）；
   * 返回中间跳板 Client 列表（成功后由调用方持有/清理，失败时内部已清理）。
   */
  async connectViaChain(
    target: ChainTarget,
    targetOpts: Record<string, unknown>,
    targetClient: Client
  ): Promise<Client[]> {
    const { jumpCfgs } = this.resolveJumpChain(target)
    const jumps: Client[] = []
    let sock: Channel | undefined
    try {
      for (let i = 0; i < jumpCfgs.length; i++) {
        const jumpCfg = jumpCfgs[i]
        const prevSock = sock
        const jumpClient = new Client()
        // 跳板自身的异常不在本方法外抛状态：链路断开会触发目标 client close 走统一重连
        jumpClient.on('error', () => {})
        try {
          await this.connectOne(jumpClient, this.buildConnectConfig(jumpCfg), prevSock)
        } catch (e) {
          try {
            jumpClient.end()
          } catch {
            /* ignore */
          }
          throw friendlyHostKeyError(e instanceof Error ? e : new Error(String(e)), jumpCfg.host, jumpCfg.port)
        }
        jumps.push(jumpClient)
        // 打洞到下一跳：中间跳板取链上后一个，最后一跳打向目标
        const next = jumpCfgs[i + 1] ?? target
        try {
          sock = await this.forwardTo(jumpClient, next.host, next.port)
        } catch (e) {
          throw e instanceof Error ? e : new Error(String(e))
        }
      }
      await this.connectOne(targetClient, targetOpts, sock)
      return jumps
    } catch (e) {
      for (const j of jumps) {
        try {
          j.end()
        } catch {
          /* 忽略销毁错误 */
        }
      }
      try {
        targetClient.end()
      } catch {
        /* 忽略销毁错误 */
      }
      throw e
    }
  }

  private setStatus(conn: ManagedConnection, status: ConnStatus, error?: string): void {
    conn.status = status
    this.onStatusChange?.(conn.serverId, status, error)
  }

  private settleResolve(conn: ManagedConnection): void {
    const pending = conn.pending
    if (!pending || pending.settled) return
    pending.settled = true
    pending.resolve()
  }

  private settleReject(conn: ManagedConnection, err: Error): void {
    const pending = conn.pending
    if (!pending || pending.settled) return
    pending.settled = true
    pending.reject(err)
  }

  /**
   * 建立连接（已连接/连接中时复用进行中的连接）。
   * @param markUser 是否用户主动发起（标签页/手动）；后台服务建连为 false，结束后自动断开
   */
  connect(serverId: string, markUser = true): Promise<void> {
    const existing = this.connections.get(serverId)
    if (existing) {
      if (existing.status === 'connected') {
        if (markUser) existing.userOwned = true
        return Promise.resolve()
      }
      if (existing.status === 'connecting' && existing.pending) {
        if (markUser) existing.userOwned = true
        return existing.pending.promise
      }
      // error / reconnecting / disconnected：清理旧连接后重建
      if (existing.reconnectTimer) {
        clearTimeout(existing.reconnectTimer)
        existing.reconnectTimer = null
      }
      this.settleReject(existing, new Error('连接已被新的请求取代'))
      this.cleanupClient(existing)
    }

    let cfg: ServerConfig
    let baseOpts: Record<string, unknown>
    try {
      cfg = this.getConfig(serverId)
      baseOpts = this.buildConnectConfig(cfg)
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e))
      // 配置读取/凭据解密失败：把挂起的旧连接清理掉并通知订阅者，避免自动重连死循环
      if (existing && this.connections.get(serverId) === existing) {
        this.connections.delete(serverId)
        this.setStatus(existing, 'error', err.message)
        this.listeners.onDisconnected?.(serverId)
      }
      return Promise.reject(err)
    }

    const pending = createPending()
    const conn: ManagedConnection = {
      serverId,
      client: null,
      jumpClients: [],
      status: 'connecting',
      manualClose: false,
      reconnectTimer: null,
      // 重连重建时继承已尝试次数（保证退避节奏连续，成功后清零）
      reconnectAttempts: existing?.reconnectAttempts ?? 0,
      userOwned: (existing?.userOwned ?? false) || markUser,
      pending
    }
    this.connections.set(serverId, conn)
    this.setStatus(conn, 'connecting')

    const client = new Client()
    conn.client = client

    client
      .on('ready', () => {
        if (this.connections.get(serverId) !== conn) {
          try {
            client.end()
          } catch {
            /* ignore */
          }
          return
        }
        conn.reconnectAttempts = 0
        this.setStatus(conn, 'connected')
        // 记录最近连接时间（空状态页"最近连接"与编辑表单用它）
        configStore.mutate((d) => {
          const s = d.servers.find((x) => x.id === serverId)
          if (s) s.lastConnectedAt = Date.now()
        })
        // 通知各服务恢复通道（终端重开 shell、转发重启、监控重启）
        this.listeners.onConnected?.(serverId)
        this.settleResolve(conn)
      })
      .on('error', (err: Error) => {
        if (this.connections.get(serverId) !== conn) return
        const friendly = friendlyHostKeyError(err, cfg.host, cfg.port)
        conn.lastError = friendly.message
        if (conn.status === 'connecting' || conn.status === 'reconnecting') {
          this.setStatus(conn, 'error', friendly.message)
          this.settleReject(conn, friendly)
        }
      })
      .on('close', () => {
        if (this.connections.get(serverId) !== conn) return
        const wasConnected = conn.status === 'connected'
        const wasPending = conn.status === 'connecting' || conn.status === 'reconnecting'
        const msg = conn.lastError ?? '连接已关闭'
        this.cleanupClient(conn)
        if (wasPending) this.settleReject(conn, new Error(msg))
        // 重连尝试中的失败（reconnectAttempts>0）也要继续退避重试，
        // 否则网络未恢复时的第一次尝试失败就会终止整条重连链
        const canReconnect =
          configStore.getAll().settings.autoReconnect &&
          !conn.manualClose &&
          (wasConnected || conn.reconnectAttempts > 0)
        if (canReconnect) {
          this.scheduleReconnect(conn)
        } else {
          this.finalizeDisconnected(conn)
          if (conn.status !== 'error') this.setStatus(conn, 'disconnected')
        }
      })
      .on('end', () => {
        // end 表示对端优雅关闭，随后会触发 close，无需额外处理
      })

    // 建链（含跳板链；失败时目标阶段走 error 事件，跳板阶段在这里统一收口）
    void this.connectViaChain(cfg, baseOpts, client)
      .then((jumps) => {
        if (this.connections.get(serverId) !== conn) {
          // 建链期间连接被断开/删除：跳板客户端没人持有，立即关掉防泄漏
          for (const j of jumps) {
            try {
              j.end()
            } catch {
              /* 忽略销毁错误 */
            }
          }
          return
        }
        conn.jumpClients = jumps
      })
      .catch((err: Error) => {
        if (this.connections.get(serverId) !== conn) return
        const friendly = friendlyHostKeyError(err, cfg.host, cfg.port)
        conn.lastError = friendly.message
        this.setStatus(conn, 'error', friendly.message)
        this.settleReject(conn, friendly)
        try {
          client.end()
        } catch {
          /* ignore */
        }
      })

    return pending.promise
  }

  /** 重连退避：2s、5s、10s、30s…（上限 30s） */
  private scheduleReconnect(conn: ManagedConnection): void {
    // 防重入：error 兜底与 close 事件可能先后各触发一次
    if (conn.reconnectTimer) {
      clearTimeout(conn.reconnectTimer)
      conn.reconnectTimer = null
    }
    const delays = [2000, 5000, 10000, 30000]
    const delay = delays[Math.min(conn.reconnectAttempts, delays.length - 1)]
    conn.reconnectAttempts++
    this.setStatus(conn, 'reconnecting')
    conn.reconnectTimer = setTimeout(() => {
      conn.reconnectTimer = null
      if (conn.manualClose) return
      this.connect(conn.serverId, false).catch(() => {
        // connect 失败时 close 已安排下一次重连；若没有（如配置错误），兜底再排一次
        if (!conn.reconnectTimer && !conn.manualClose && this.connections.get(conn.serverId) === conn) {
          this.scheduleReconnect(conn)
        }
      })
    }, delay)
  }

  /** 断开后清理：停重连、通知服务（含终端会话结束） */
  private finalizeDisconnected(conn: ManagedConnection): void {
    if (conn.reconnectTimer) {
      clearTimeout(conn.reconnectTimer)
      conn.reconnectTimer = null
    }
    this.listeners.onDisconnected?.(conn.serverId)
  }

  private cleanupClient(conn: ManagedConnection): void {
    this.cleanupJumpClients(conn)
    if (conn.client) {
      try {
        conn.client.end()
      } catch {
        /* 忽略销毁错误 */
      }
      conn.client = null
    }
  }

  /** 断开跳板链中间连接（先断跳板，下游通道随链路逐级断开触发目标重连/清理） */
  private cleanupJumpClients(conn: ManagedConnection): void {
    for (const c of conn.jumpClients) {
      try {
        c.end()
      } catch {
        /* 忽略销毁错误 */
      }
    }
    conn.jumpClients = []
  }

  /**
   * 确保已连接并拿到 Client（所有服务的入口）
   * 未连接时自动建连；连接中断开中会重新建连。
   */
  async ensure(serverId: string): Promise<Client> {
    const conn = this.connections.get(serverId)
    if (conn && conn.status === 'connected' && conn.client) return conn.client
    await this.connect(serverId, false)
    const c = this.connections.get(serverId)
    if (c?.status === 'connected' && c.client) return c.client
    throw new Error('连接建立失败')
  }

  /**
   * 后台工作（部署/隧道/传输）持有连接：持有期间 disconnect() 不真正断开，
   * 最后一个持有释放时若已请求断开则此时执行。返回释放函数（幂等）。
   */
  async hold(serverId: string): Promise<() => void> {
    await this.connect(serverId, false).catch(() => undefined)
    this.holds.set(serverId, (this.holds.get(serverId) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const n = (this.holds.get(serverId) ?? 1) - 1
      if (n > 0) {
        this.holds.set(serverId, n)
      } else {
        this.holds.delete(serverId)
        if (this.pendingDisconnect.delete(serverId)) {
          this.disconnect(serverId, true)
        } else {
          // 仅由后台任务建立的连接（用户没有打开标签）：释放后自动断开，避免闲置连接常驻
          const conn = this.connections.get(serverId)
          if (conn && !conn.userOwned) this.disconnect(serverId, true)
        }
      }
    }
  }

  /**
   * 立即断开连接（手动按钮/最后一个标签关闭/退出应用）。
   * 有后台工作持有时延后到持有释放（force=true 用于退出/删服务器，无条件断开）。
   */
  disconnect(serverId: string, force = false): void {
    if (!force && (this.holds.get(serverId) ?? 0) > 0) {
      this.pendingDisconnect.add(serverId)
      return
    }
    this.pendingDisconnect.delete(serverId)
    const conn = this.connections.get(serverId)
    if (!conn) return
    conn.manualClose = true
    if (conn.reconnectTimer) {
      clearTimeout(conn.reconnectTimer)
      conn.reconnectTimer = null
    }
    this.settleReject(conn, new Error('连接已断开'))
    this.cleanupClient(conn)
    conn.status = 'disconnected'
    this.onStatusChange?.(serverId, 'disconnected')
    this.listeners.onDisconnected?.(serverId)
    this.connections.delete(serverId)
  }

  /** 查询连接状态（未知服务器视为未连接） */
  getStatus(serverId: string): ConnStatus {
    return this.connections.get(serverId)?.status ?? 'disconnected'
  }

  /** 拿当前已连接的 Client（不建连；未连接返回 null） */
  tryGetClient(serverId: string): Client | null {
    const conn = this.connections.get(serverId)
    if (conn && conn.status === 'connected' && conn.client) return conn.client
    return null
  }

  /** 应用退出前断开全部连接（无条件） */
  disconnectAll(): void {
    for (const serverId of [...this.connections.keys()]) this.disconnect(serverId, true)
  }
}

export const connectionManager = new ConnectionManager()
