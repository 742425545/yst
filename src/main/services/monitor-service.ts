import type { Client, ClientChannel } from 'ssh2'
import { StringDecoder } from 'string_decoder'
import { Notification } from 'electron'
import type { MonitorSnapshot, MonitorToggleRequest } from '@shared/types'
import { connectionManager } from './connection-manager'
import { configStore } from '../store/config-store'
import { getMainWindow } from '../window'
import { evaluateAlerts, type AlertThresholds } from './monitor-alert'
import { parseMonitorOutput, type NetSnapshot } from './monitor-parse'

/**
 * 采集脚本：带分隔标记输出 CPU（间隔 1 秒两次采样）、内存、负载、
 * 运行时长、磁盘、网卡字节数。仅依赖 /proc 与 df，无第三方命令。
 */
const COLLECT_SCRIPT = `echo ===YST_CPU_A===; grep '^cpu ' /proc/stat; sleep 1; grep '^cpu ' /proc/stat; echo ===YST_MEM===; grep -E '^(MemTotal|MemAvailable|SwapTotal|SwapFree):' /proc/meminfo; echo ===YST_LOAD===; cat /proc/loadavg; echo ===YST_UP===; awk '{print $1}' /proc/uptime; echo ===YST_DF===; df -B1 -P | tail -n +2; echo ===YST_NET===; cat /proc/net/dev; echo ===YST_END===`

/** 代码结束标记（确认采集脚本完整跑完） */
const END_MARKER = '===YST_END==='

/** 一台服务器的监控采集状态 */
interface MonitorState {
  /** 期望开关（视图打开时 true，关闭视图置 false） */
  desired: boolean
  /** 采集间隔（秒） */
  intervalSec: number
  /** 定时器 */
  timer: NodeJS.Timeout | null
  /** 上一次网卡字节快照（算速率用） */
  lastNet: NetSnapshot | null
  /** 后台告警采集（监控页关闭后降频续采，只喂告警评估；页面打开时为 false） */
  background: boolean
}

/** 后台告警采集间隔（秒）：监控页开着的走页面间隔（5s），页面关掉后降到该值 */
const ALERT_INTERVAL_SEC = 60

/**
 * 监控服务：定时 exec 采集脚本并解析为 MonitorSnapshot 推送渲染进程。
 * 解析逻辑在 monitor-parse.ts（纯函数，可单测）。
 * 服务器断开自动暂停，连接恢复后按 desired 状态自动续采。
 */
class MonitorService {
  private readonly states = new Map<string, MonitorState>()
  /** 告警开关（设置保存/启动时由 ipc 层同步） */
  private alertsEnabled = false
  /** 每服务器的告警中 key 集合（cpu / mem / disk:<挂载点>），恢复滞后由它承载 */
  private readonly alertStates = new Map<string, Set<string>>()
  /** 事件推送（ipc 层注入） */
  emit: ((topic: string, payload: unknown) => void) | null = null

  /** 开/关采集 */
  toggle(req: MonitorToggleRequest): void {
    if (req.enabled) {
      const raw = Number(req.intervalSec)
      const interval = Number.isFinite(raw) && raw > 0 ? Math.max(1, Math.floor(raw)) : 5
      const existing = this.states.get(req.serverId)
      if (existing) {
        // 复用已有 state（可能来自后台告警采集）：先清旧 timer 再切回前台间隔
        if (existing.timer) {
          clearTimeout(existing.timer)
          existing.timer = null
        }
        existing.desired = true
        existing.intervalSec = interval
        existing.background = false
        existing.lastNet = null
        this.schedule(req.serverId, 0, existing)
      } else {
        const st: MonitorState = { desired: true, intervalSec: interval, timer: null, lastNet: null, background: false }
        this.states.set(req.serverId, st)
        this.schedule(req.serverId, 0, st)
      }
    } else {
      const st = this.states.get(req.serverId)
      if (!st) return
      if (st.timer) clearTimeout(st.timer)
      st.timer = null
      if (this.alertsEnabled && connectionManager.tryGetClient(req.serverId)) {
        // 监控页关了但告警开着：降频续采（只喂告警），网卡速率基准重置（间隔变了，旧基准失真）
        st.background = true
        st.intervalSec = ALERT_INTERVAL_SEC
        st.lastNet = null
        this.schedule(req.serverId, ALERT_INTERVAL_SEC * 1000, st)
      } else {
        this.states.delete(req.serverId)
        this.alertStates.delete(req.serverId)
      }
    }
  }

  /** 告警开关切换（设置保存时调用）：开启时给已连接的服务器补起后台采集，关闭时清掉纯后台状态 */
  setAlertsEnabled(enabled: boolean): void {
    this.alertsEnabled = enabled
    if (enabled) {
      for (const s of configStore.getAll().servers) this.ensureBackground(s.id)
    } else {
      for (const [serverId, st] of this.states) {
        if (!st.background) continue
        if (st.timer) clearTimeout(st.timer)
        this.states.delete(serverId)
        this.alertStates.delete(serverId)
      }
    }
  }

  /** 服务器断开：暂停定时器，保留 desired 供重连后续采 */
  onServerDisconnected(serverId: string): void {
    const st = this.states.get(serverId)
    if (st?.timer) clearTimeout(st.timer)
    if (st) st.timer = null
    // 断开即失联：告警状态清零，重连后重新评估（避免凭旧状态吞掉新告警）
    this.alertStates.delete(serverId)
    // 服务器已被删除：清掉后台采集状态
    if (st && !configStore.getAll().servers.some((s) => s.id === serverId)) {
      this.states.delete(serverId)
    }
  }

  /** 服务器重连成功：若仍在监控则立即采一次；告警开着且没有采集的补起后台采集 */
  onServerConnected(serverId: string): void {
    const st = this.states.get(serverId)
    if (st?.desired) {
      this.schedule(serverId, 0, st)
      return
    }
    if (this.alertsEnabled) this.ensureBackground(serverId)
  }

  /** 起一条后台告警采集（已有采集或服务器未连接时跳过——不为了告警主动拉起 SSH） */
  private ensureBackground(serverId: string): void {
    if (this.states.has(serverId) || !connectionManager.tryGetClient(serverId)) return
    const st: MonitorState = { desired: true, intervalSec: ALERT_INTERVAL_SEC, timer: null, lastNet: null, background: true }
    this.states.set(serverId, st)
    this.schedule(serverId, 0, st)
  }

  /** 安排一次采集（delayMs 后执行） */
  private schedule(serverId: string, delayMs: number, st?: MonitorState): void {
    const state = st ?? this.states.get(serverId)
    if (!state || this.states.get(serverId) !== state) return
    if (state.timer) clearTimeout(state.timer)
    state.timer = setTimeout(() => {
      state.timer = null
      if (this.states.get(serverId) !== state) return
      void this.sample(serverId, state)
    }, delayMs)
  }

  /** 执行一次采集并解析 */
  private async sample(serverId: string, st: MonitorState): Promise<void> {
    if (this.states.get(serverId) !== st) return
    // 未连接时不强连（避免仅开监控就拉起连接），等连接恢复；也不重排定时器，由 onServerConnected 续采
    const client: Client | null = connectionManager.tryGetClient(serverId)
    if (!client) return
    try {
      const output = await this.execScript(client, COLLECT_SCRIPT)
      if (this.states.get(serverId) !== st) return
      const { snapshot, netSnapshot } = parseMonitorOutput(serverId, output, st.lastNet)
      st.lastNet = netSnapshot
      this.emit?.('monitor:snapshot', snapshot)
      this.maybeAlert(serverId, snapshot)
    } catch (e) {
      if (this.states.get(serverId) === st) console.error('监控采集失败', e)
    }
    // 采集期间状态可能被关闭/切换；仍应采集且连接仍在时再排下一次
    if (this.states.get(serverId) === st && connectionManager.tryGetClient(serverId)) {
      this.schedule(serverId, st.intervalSec * 1000, st)
    }
  }

  /** 告警评估：新触发的项合并成一条系统通知（同一项持续超高只提醒一次，恢复滞后见 monitor-alert.ts） */
  private maybeAlert(serverId: string, snapshot: MonitorSnapshot): void {
    const s = configStore.getAll().settings
    if (!s.alertEnabled) return
    const th: AlertThresholds = {
      cpuPercent: s.alertCpuPercent,
      memPercent: s.alertMemPercent,
      diskPercent: s.alertDiskPercent
    }
    const prev = this.alertStates.get(serverId) ?? new Set<string>()
    const { fired, state } = evaluateAlerts(snapshot, th, prev)
    this.alertStates.set(serverId, state)
    if (!fired.length) return
    const cfg = connectionManager.getServerConfig(serverId)
    try {
      const n = new Notification({
        title: `资源告警 · ${cfg ? cfg.name : '服务器'}`,
        body: fired.map((f) => f.text).join('\n')
      })
      n.on('click', () => getMainWindow()?.show())
      n.show()
    } catch (e) {
      console.warn('告警通知发送失败', e)
    }
  }

  /** exec 执行脚本收集全部输出（跨 chunk 解码；超时兜底；必须退出码 0 且带结束标记才算有效） */
  private execScript(client: Client, script: string): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      let stream: ClientChannel | null = null
      let settled = false
      const finish = (err: Error | null, out?: string): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (err) reject(err)
        else resolve(out ?? '')
      }
      const timer = setTimeout(() => {
        try {
          stream?.close()
          stream?.destroy()
        } catch {
          /* 通道可能已关闭 */
        }
        finish(new Error('监控采集超时（命令 10 秒未返回）'))
      }, 10_000)
      client.exec(script, (err, s) => {
        if (err) return finish(err)
        if (settled) {
          try {
            s.close()
          } catch {
            /* ignore */
          }
          return
        }
        stream = s
        let out = ''
        const dec = new StringDecoder('utf8')
        s.on('data', (d: Buffer) => (out += dec.write(d)))
        s.on('error', (e: Error) => finish(e))
        s.on('close', (code: number | null, signal?: string) => {
          const full = out + dec.end()
          if (code !== 0) {
            return finish(new Error(`监控采集命令异常结束（${code == null ? (signal ?? '通道关闭') : `exit ${code}`}）`))
          }
          if (!full.includes(END_MARKER)) {
            return finish(new Error('监控采集输出不完整（缺少结束标记）'))
          }
          finish(null, full)
        })
      })
    })
  }
}

export const monitorService = new MonitorService()
