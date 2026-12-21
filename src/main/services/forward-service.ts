import net from 'net'
import type { Client, ClientChannel } from 'ssh2'
import type { ForwardRule, ForwardRuntime } from '@shared/types'
import { connectionManager } from './connection-manager'
import { configStore } from '../store/config-store'

/** 一条转发规则的运行时状态 */
interface ForwardState {
  rule: ForwardRule
  /** local 转发的本地监听服务 */
  netServer: net.Server | null
  /** local 转发的活跃接入 socket（stop 时主动断开，避免残留连接继续转发） */
  sockets: Set<net.Socket>
  /** 当前活跃的转发连接数 */
  connections: number
  /** 运行状态 */
  status: 'stopped' | 'running' | 'error'
  error?: string
  /** 运行期间持有的连接（释放时若已无标签页则断开服务器连接） */
  releaseConn?: () => void
}

/**
 * 端口转发服务：
 * - local 本地转发：本机 listenHost:listenPort 监听，数据经 SSH 转发到服务器可达的 targetHost:targetPort
 * - remote 远程转发：服务器上监听 listenHost:listenPort，数据转发到本机可达的 targetHost:targetPort
 * 服务器连接建立后自动拉起 autoStart 的规则；断开时全部停止并复位。
 */
class ForwardService {
  private readonly states = new Map<string, ForwardState>()
  /** 已接好 'tcp connection' 处理器的服务器 */
  private readonly wiredServers = new Set<string>()
  /** 启动进行中的规则（连接建立期间防重复点击） */
  private readonly starting = new Set<string>()
  /** 事件推送（ipc 层注入） */
  emit: ((topic: string, payload: unknown) => void) | null = null

  private broadcast(state: ForwardState): void {
    const rt: ForwardRuntime = {
      ruleId: state.rule.id,
      status: state.status,
      error: state.error,
      connectionCount: state.connections
    }
    this.emit?.('forward:runtime', rt)
  }

  /** 给 ssh2 Client 接远程转发的入站连接处理器（每台服务器只接一次） */
  private wireClient(serverId: string, client: Client): void {
    if (this.wiredServers.has(serverId)) return
    this.wiredServers.add(serverId)
    client.on('tcp connection', (info: { destIP: string; destPort: number }, accept: () => ClientChannel) => {
      this.handleTcpConnection(serverId, info, accept)
    })
    client.once('close', () => this.wiredServers.delete(serverId))
  }

  /** 启动一条规则（要求服务器已连接） */
  async start(ruleId: string): Promise<void> {
    const rule = configStore.getAll().forwards.find((r) => r.id === ruleId)
    if (!rule) throw new Error('转发规则不存在')
    const existed = this.states.get(ruleId)
    if (existed?.status === 'running') return
    // 防重入：ensure 建连期间（几秒内状态仍是已停止）重复点击会建出第二个监听，
    // 端口被占后 states 里的状态被覆盖，旧监听从此关不掉
    if (this.starting.has(ruleId)) return
    this.starting.add(ruleId)
    try {
      const state: ForwardState = { rule, netServer: null, sockets: new Set(), connections: 0, status: 'stopped' }
      this.states.set(ruleId, state)

      const client = await connectionManager.ensure(rule.serverId)
      this.wireClient(rule.serverId, client)
      if (rule.forwardType === 'local') {
        await this.startLocal(state, client)
      } else {
        await this.startRemote(state, client)
      }
      // 运行期间持有连接：最后一个标签页关闭不再中断转发，断开随持有释放执行
      state.releaseConn = await connectionManager.hold(rule.serverId)
    } finally {
      this.starting.delete(ruleId)
    }
  }

  /** 本地转发：net.Server -> client.forwardOut */
  private startLocal(state: ForwardState, client: Client): Promise<void> {
    const { rule } = state
    return new Promise<void>((resolve, reject) => {
      const server = net.createServer((socket) => {
        state.sockets.add(socket)
        socket.on('close', () => state.sockets.delete(socket))
        // 本地客户端异常断开（RST）没有 error 监听会成为主进程未捕获异常
        socket.on('error', () => socket.destroy())
        try {
          client.forwardOut('', 0, rule.targetHost, rule.targetPort, (err, stream) => {
            if (err || !stream) {
              socket.destroy()
              return
            }
            state.connections++
            this.broadcast(state)
            socket.pipe(stream).pipe(socket)
            // socket 与 stream 任一关闭即算这条连接结束（两个 close 都会到，只减一次）
            let cleaned = false
            const cleanup = (): void => {
              if (cleaned) return
              cleaned = true
              state.connections = Math.max(0, state.connections - 1)
              this.broadcast(state)
            }
            socket.on('close', cleanup)
            stream.on('close', cleanup)
          })
        } catch {
          // 连接已断开时 forwardOut 同步抛错：断开这条本地接入即可，不崩主进程
          socket.destroy()
        }
      })
      server.on('error', (err) => {
        state.status = 'error'
        state.error = err.message
        state.netServer = null
        this.broadcast(state)
        // 绑定失败（EADDRINUSE/EACCES 等）时拒绝 Promise，让 forward:start 把错误抛回渲染层提示；
        // listen 已成功后的迟发 error 再走 reject 是 no-op，不影响已 resolve 的启动流程
        reject(err)
      })
      server.listen(rule.listenPort, rule.listenHost, () => {
        state.netServer = server
        state.status = 'running'
        state.error = undefined
        this.broadcast(state)
        resolve()
      })
    })
  }

  /** 远程转发：client.forwardIn 让服务器监听 */
  private async startRemote(state: ForwardState, client: Client): Promise<void> {
    const { rule } = state
    await new Promise<void>((resolve, reject) => {
      client.forwardIn(rule.listenHost, rule.listenPort, (err) => (err ? reject(err) : resolve()))
    })
    state.status = 'running'
    state.error = undefined
    this.broadcast(state)
  }

  /** 远程转发入站连接：转发到本机 target */
  private handleTcpConnection(serverId: string, info: { destIP: string; destPort: number }, accept: () => ClientChannel): void {
    for (const state of this.states.values()) {
      const { rule } = state
      if (rule.serverId !== serverId || rule.forwardType !== 'remote' || state.status !== 'running') continue
      const hostMatch = rule.listenHost === info.destIP || rule.listenHost === '0.0.0.0' || rule.listenHost === ''
      if (!hostMatch || info.destPort !== rule.listenPort) continue
      const stream = accept()
      const socket = net.connect(rule.targetPort, rule.targetHost, () => {
        state.connections++
        this.broadcast(state)
      })
      // 本机目标没监听/域名解析失败：没有 error 监听会成为主进程未捕获异常
      socket.on('error', () => {
        socket.destroy()
        stream.destroy()
      })
      stream.pipe(socket).pipe(stream)
      // 两路 close 只算一次（否则并发多条连接时计数重复扣减）
      let cleaned = false
      const cleanup = (): void => {
        if (cleaned) return
        cleaned = true
        state.connections = Math.max(0, state.connections - 1)
        this.broadcast(state)
      }
      socket.on('close', cleanup)
      stream.on('close', cleanup)
      return
    }
  }

  /** 停止一条规则（本地关监听 / 远程撤销监听） */
  stop(ruleId: string): void {
    const state = this.states.get(ruleId)
    if (!state) return
    const { rule } = state
    if (state.netServer) {
      // 先断开已有连接再关监听（close() 只是不再接受新连接，既有连接需主动 destroy）
      for (const socket of state.sockets) socket.destroy()
      state.sockets.clear()
      state.netServer.close()
      state.netServer.removeAllListeners('connection')
      state.netServer.unref()
      state.netServer = null
    }
    if (rule.forwardType === 'remote') {
      const client = connectionManager.tryGetClient(rule.serverId)
      if (client) client.unforwardIn(rule.listenHost, rule.listenPort)
    }
    state.status = 'stopped'
    state.connections = 0
    state.releaseConn?.()
    state.releaseConn = undefined
    this.broadcast(state)
  }

  /** 服务器连接建立：重启之前在跑的规则和 autoStart 规则（重连后是新的 Client，旧监听全部作废） */
  onServerConnected(serverId: string): void {
    for (const r of configStore.getAll().forwards) {
      if (r.serverId !== serverId) continue
      const wasRunning = this.states.get(r.id)?.status === 'running'
      if (wasRunning || r.autoStart) {
        // stop 先清掉绑在旧 Client 上的状态（否则 start 会被"已在运行"短路，旧 netServer 永远关不掉）
        this.stop(r.id)
        this.start(r.id).catch(() => undefined)
      }
    }
  }

  /** 规则保存后：勾选自动启动且服务器当前已连接时立即拉起（autoStart 原本只在连接建立瞬间消费） */
  onRuleSaved(rule: ForwardRule): void {
    if (!rule.autoStart || connectionManager.getStatus(rule.serverId) !== 'connected') return
    this.start(rule.id).catch(() => undefined)
  }

  /** 服务器断开：全部规则复位为 stopped（重连成功后按 onServerConnected 重启） */
  onServerDisconnected(serverId: string): void {
    for (const state of this.states.values()) {
      if (state.rule.serverId !== serverId) continue
      if (state.netServer) {
        state.netServer.close()
        state.netServer.removeAllListeners('connection')
        state.netServer.unref()
        state.netServer = null
      }
      state.status = 'stopped'
      state.connections = 0
      state.releaseConn?.()
      state.releaseConn = undefined
      this.broadcast(state)
    }
  }

  /** 全部规则运行时快照 */
  listRuntime(): ForwardRuntime[] {
    const out: ForwardRuntime[] = []
    for (const state of this.states.values()) {
      out.push({ ruleId: state.rule.id, status: state.status, error: state.error, connectionCount: state.connections })
    }
    return out
  }
}

export const forwardService = new ForwardService()
