import { StringDecoder } from 'string_decoder'
import type { Client, ClientChannel } from 'ssh2'
import type { BatchProgressEvent, BatchRunRequest, BatchServerState } from '@shared/types'
import { connectionManager } from './connection-manager'
import { configStore } from '../store/config-store'

/** 单机输出上限：超过截头（保留尾部，报错信息通常在末尾） */
const OUTPUT_LIMIT = 256 * 1024
/** 历史条目上限 */
const HISTORY_LIMIT = 50
/** 单轮并发上限：超出排队（过多并发通道会打爆小内存服务器与本地窗口） */
const CONCURRENCY = 8

/** 一个执行中的 run */
interface ActiveRun {
  runId: string
  /** 服务器 -> 状态（快照的生成源） */
  states: Map<string, BatchServerState>
  /** 尚未启动的服务器（并发受控逐个取出） */
  queue: string[]
  /** 各服务器的连接持有释放函数（全部结束后统一释放：闲置连接不留尾巴） */
  releases: Map<string, () => void>
  /** 超时定时器 */
  timers: Map<string, NodeJS.Timeout>
  /** 服务器 -> 进行中的 exec 通道（取消时逐个关闭） */
  streams: Map<string, ClientChannel>
  /** 已被用户取消（迟到的 close 事件不再改写状态） */
  canceled: boolean
}

/**
 * 跨服务器批量执行：每台服务器一条 exec 通道并行跑同一命令，
 * 输出增量与状态变化以全量快照推送（states 就几十条，全量替换最简单可靠）。
 *
 * 连接生命周期：执行期间 hold 连接（最后一个标签关闭不断）；
 * 结束后若该服务器已无标签，主动断开（批量不该让 15 台机器全部长连）。
 */
class BatchService {
  /** runId -> 活动执行 */
  private readonly runs = new Map<string, ActiveRun>()
  /** 事件推送（ipc 层注入） */
  emit: ((topic: string, payload: unknown) => void) | null = null

  /** 发起一轮批量执行（幂等：同 runId 已在跑则忽略） */
  async run(req: BatchRunRequest): Promise<void> {
    if (this.runs.has(req.runId) || !req.serverIds.length) return
    const run: ActiveRun = {
      runId: req.runId,
      states: new Map(),
      queue: [],
      releases: new Map(),
      timers: new Map(),
      streams: new Map(),
      canceled: false
    }
    this.runs.set(req.runId, run)
    for (const id of req.serverIds) {
      run.states.set(id, { serverId: id, status: 'pending', exitCode: null, durationMs: 0, output: '' })
    }
    this.pushSnapshot(run)
    this.recordHistory(req.command)
    // 并发受控：先灌满 CONCURRENCY，其余入队，每台结束时补位
    run.queue = [...req.serverIds]
    const timeoutMs = Math.max(1, req.timeoutSec) * 1000
    this.fillSlots(run, req.command, timeoutMs)
  }

  /** 取消一轮执行：关闭全部进行中的 exec 通道，未结束的标记为 error */
  cancel(runId: string): void {
    const run = this.runs.get(runId)
    if (!run) return
    run.canceled = true
    run.queue = []
    for (const stream of run.streams.values()) {
      try {
        stream.close()
      } catch {
        /* 通道可能已关闭 */
      }
    }
    for (const st of run.states.values()) {
      if (st.status === 'running' || st.status === 'pending') {
        st.status = 'error'
        if (!st.output) st.output = '已取消'
      }
    }
    this.finishRun(run)
  }

  /** 从队列取服务器启动，直到并发槽满 */
  private fillSlots(run: ActiveRun, command: string, timeoutMs: number): void {
    while (run.queue.length) {
      const running = [...run.states.values()].filter((s) => s.status === 'running').length
      if (running >= CONCURRENCY) return
      const id = run.queue.shift()
      if (!id) return
      void this.execOnServer(run, id, command, timeoutMs)
    }
  }

  /** 单台执行：exec + 流式累积 + 超时 kill */
  private async execOnServer(run: ActiveRun, serverId: string, command: string, timeoutMs: number): Promise<void> {
    const st = run.states.get(serverId)
    if (!st) return
    st.status = 'running'
    const startedAt = Date.now()
    this.pushSnapshot(run)
    let client: Client
    try {
      client = await connectionManager.ensure(serverId)
      run.releases.set(serverId, await connectionManager.hold(serverId))
    } catch (e) {
      st.status = 'error'
      st.output = String(e instanceof Error ? e.message : e)
      st.durationMs = Date.now() - startedAt
      this.onOneDone(run, command, timeoutMs)
      return
    }
    client.exec(command, (err, stream) => {
      if (err) {
        st.status = 'error'
        st.output = String(err)
        st.durationMs = Date.now() - startedAt
        this.onOneDone(run, command, timeoutMs)
        return
      }
      if (run.canceled) {
        try {
          stream.close()
        } catch {
          /* 已关闭 */
        }
        return
      }
      run.streams.set(serverId, stream)
      const decOut = new StringDecoder('utf8')
      const append = (text: string): void => {
        st.output += text
        if (st.output.length > OUTPUT_LIMIT) st.output = st.output.slice(-OUTPUT_LIMIT)
      }
      stream.on('data', (d: Buffer) => append(decOut.write(d)))
      // 客户端模式 stderr 走独立子流（channel.on('stderr') 是服务端 API，收不到）
      stream.stderr?.on('data', (d: Buffer) => append(d.toString('utf8')))
      stream.on('exit', (code: number | null) => {
        st.exitCode = code
      })
      stream.on('close', () => {
        run.streams.delete(serverId)
        clearTimeout(run.timers.get(serverId))
        run.timers.delete(serverId)
        if (run.canceled) return
        st.durationMs = Date.now() - startedAt
        // 超时标记不被覆盖：kill 后 close 事件里 exitCode 多为非 0，不保护会误标成 error
        if (st.status !== 'timeout') {
          st.status = st.exitCode === 0 ? 'success' : 'error'
          if (!st.output && st.exitCode !== 0 && st.exitCode !== null) st.output = `退出码 ${st.exitCode}`
        }
        // 唯一收尾路径：超时 kill 也走这里（close 事件必然到达，ssh2 补丁保证）
        this.onOneDone(run, command, timeoutMs)
      })
      run.timers.set(
        serverId,
        setTimeout(() => {
          if (run.canceled) return
          st.status = 'timeout'
          st.durationMs = Date.now() - startedAt
          if (!st.output) st.output = `执行超时（超过 ${Math.round(timeoutMs / 1000)} 秒，已终止）`
          try {
            stream.close()
          } catch {
            /* 通道可能已关闭 */
          }
        }, timeoutMs)
      )
    })
  }

  /** 一台结束：推快照 + 补位 + 全部结束时收尾 */
  private onOneDone(run: ActiveRun, command: string, timeoutMs: number): void {
    if (run.canceled) return
    this.pushSnapshot(run)
    const allDone = [...run.states.values()].every((s) => s.status !== 'pending' && s.status !== 'running')
    if (allDone) this.finishRun(run)
    else this.fillSlots(run, command, timeoutMs)
  }

  /** 全部结束：释放连接持有 + 清理。
   * 闲置断开由渲染端收尾：BatchView 看到全部结束时，对"无标签"的目标服务器发 conn:disconnect
   * （hold 此时已释放，disconnect 立即生效；有标签的机器不发、也不会误断）。 */
  private finishRun(run: ActiveRun): void {
    for (const t of run.timers.values()) clearTimeout(t)
    run.timers.clear()
    run.streams.clear()
    this.runs.delete(run.runId)
    for (const release of run.releases.values()) release()
    run.releases.clear()
    this.pushSnapshot(run)
  }

  /** 进度快照推送 */
  private pushSnapshot(run: ActiveRun): void {
    const ev: BatchProgressEvent = {
      runId: run.runId,
      states: [...run.states.values()]
    }
    this.emit?.('batch:progress', ev)
  }

  /** 命令入历史（去重、计数、按最近使用排序、截断上限） */
  private recordHistory(command: string): void {
    configStore.mutate((data) => {
      const list = data.batchHistory ?? (data.batchHistory = [])
      const found = list.find((h) => h.command === command)
      if (found) {
        found.lastUsedAt = Date.now()
        found.usedCount += 1
      } else {
        list.unshift({ command, lastUsedAt: Date.now(), usedCount: 1 })
      }
      list.sort((a, b) => b.lastUsedAt - a.lastUsedAt)
      if (list.length > HISTORY_LIMIT) list.length = HISTORY_LIMIT
    })
  }
}

export const batchService = new BatchService()
