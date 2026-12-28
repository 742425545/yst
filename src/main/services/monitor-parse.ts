import type { DiskUsage, MonitorSnapshot, NetRate } from '@shared/types'

/** 解析一段 cpu 行，返回 [总时间, 空闲时间]（单位：jiffies） */
export function parseCpu(line: string): [number, number] {
  const parts = line.trim().split(/\s+/)
  const vals = parts.slice(1).map(Number)
  const idle = (vals[3] || 0) + (vals[4] || 0) // idle + iowait
  const total = vals.reduce((a, b) => a + (b || 0), 0)
  return [total, idle]
}

/** 网卡字节快照（速率估算用） */
export interface NetSnapshot {
  /** 网卡名 -> { 收字节, 发字节 } */
  net: Map<string, { rx: number; tx: number }>
  /** 快照时间（毫秒） */
  at: number
}

/**
 * 解析监控采集脚本输出（===YST_*=== 分节）为快照，并计算与上次快照的网卡速率。
 * 纯函数，便于单元测试。
 */
export function parseMonitorOutput(
  serverId: string,
  output: string,
  prev: NetSnapshot | null
): { snapshot: MonitorSnapshot; netSnapshot: NetSnapshot } {
  const sections: Record<string, string> = {}
  let current = ''
  for (const line of output.split('\n')) {
    const m = line.match(/^===YST_(\w+)===/)
    if (m) {
      current = m[1]
      sections[current] = ''
    } else if (current) {
      sections[current] += line + '\n'
    }
  }

  // CPU：两次采样差值
  const cpuLines = (sections.CPU_A || '').trim().split('\n').filter(Boolean)
  let cpuPercent = 0
  if (cpuLines.length >= 2) {
    const [t0, i0] = parseCpu(cpuLines[0])
    const [t1, i1] = parseCpu(cpuLines[1])
    const dt = t1 - t0
    const di = i1 - i0
    if (dt > 0) cpuPercent = Math.max(0, Math.min(100, ((dt - di) / dt) * 100))
  }

  // 内存（meminfo 单位 kB）
  const mem: Record<string, number> = {}
  for (const line of (sections.MEM || '').split('\n')) {
    const m = line.match(/^(\w+):\s+(\d+)\s*kB/)
    if (m) mem[m[1]] = Number(m[2]) * 1024
  }
  const memTotal = mem.MemTotal || 0
  const memUsed = memTotal - (mem.MemAvailable || 0)

  // 负载
  const load = (sections.LOAD || '').trim().split(/\s+/).map(Number)
  // 运行时长
  const uptimeSec = Number((sections.UP || '').trim()) || 0

  // 磁盘（df -B1 -P：设备 总量 已用 可用 使用率 挂载点；挂载点可含空格，从剩余字段还原）
  const disks: DiskUsage[] = []
  for (const line of (sections.DF || '').split('\n')) {
    const m = line.trim().match(/^(\S+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)%\s+(.+)$/)
    if (!m) continue
    const [, fs, total, used, , , mountRaw] = m
    // 过滤伪文件系统
    if (
      /^(tmpfs|devtmpfs|squashfs|overlay|udev|proc|sysfs|cgroup2?|devpts|mqueue|hugetlbfs|debugfs|tracefs|securityfs|pstore|fusectl|configfs|autofs|binfmt_misc|rpc_pipefs|nsfs|bpf)$/.test(
        fs
      )
    ) {
      continue
    }
    disks.push({ mount: mountRaw.trim(), total: Number(total), used: Number(used) })
  }

  // 网卡速率
  const networks: NetRate[] = []
  const now = Date.now()
  const netNow = new Map<string, { rx: number; tx: number }>()
  for (const line of (sections.NET || '').split('\n')) {
    const m = line.trim().match(/^(\S+?):\s*(.*)$/)
    if (!m) continue
    const name = m[1]
    if (name === 'lo') continue
    const fields = m[2].trim().split(/\s+/).map(Number)
    if (fields.length < 16) continue
    const rx = fields[0]
    const tx = fields[8]
    netNow.set(name, { rx, tx })
    const p = prev?.net.get(name)
    const dtSec = prev ? (now - prev.at) / 1000 : 0
    if (p && dtSec > 0.5) {
      networks.push({
        name,
        rxBytesPerSec: Math.max(0, (rx - p.rx) / dtSec),
        txBytesPerSec: Math.max(0, (tx - p.tx) / dtSec)
      })
    }
  }

  const snapshot: MonitorSnapshot = {
    serverId,
    timestamp: now,
    cpuPercent: Math.round(cpuPercent * 10) / 10,
    memTotal,
    memUsed,
    swapTotal: mem.SwapTotal || 0,
    swapUsed: (mem.SwapTotal || 0) - (mem.SwapFree || 0),
    load1: load[0] || 0,
    load5: load[1] || 0,
    load15: load[2] || 0,
    uptimeSec,
    disks,
    networks
  }
  return { snapshot, netSnapshot: { net: netNow, at: now } }
}
