import type { MonitorSnapshot } from '@shared/types'

/** 告警阈值配置（0 表示该项不检查） */
export interface AlertThresholds {
  /** CPU 使用率阈值（百分比） */
  cpuPercent: number
  /** 内存使用率阈值（百分比） */
  memPercent: number
  /** 磁盘使用率阈值（百分比，逐挂载点） */
  diskPercent: number
}

/** 一条新触发的告警 */
export interface AlertItem {
  /** 告警键：cpu / mem / disk:<挂载点> */
  key: string
  /** 人类可读文案，如 "CPU 使用率 96.2%（阈值 90%）" */
  text: string
}

/** 恢复滞后（百分点）：回落到阈值以下该值才算恢复，避免在阈值附近反复弹 */
export const RECOVER_MARGIN = 5

/**
 * 评估一次监控快照，产出"新触发"的告警与新的告警状态集合。
 * 状态语义：key 在集合中 = 该项处于告警中（不再重复提醒）；
 * 数值回落到 阈值-RECOVER_MARGIN 以下才移出集合，之后再次越线会重新提醒。
 * 纯函数：不持有状态，由调用方按服务器保管 state。
 */
export function evaluateAlerts(
  snapshot: MonitorSnapshot,
  th: AlertThresholds,
  prev: Set<string>
): { fired: AlertItem[]; state: Set<string> } {
  const state = new Set<string>()
  const fired: AlertItem[] = []
  const check = (key: string, value: number, threshold: number, label: string): void => {
    if (threshold <= 0) return // 该项未启用
    const was = prev.has(key)
    if (value >= threshold) {
      state.add(key)
      if (!was) fired.push({ key, text: `${label} ${value.toFixed(1)}%（阈值 ${threshold}%）` })
    } else if (was && value > threshold - RECOVER_MARGIN) {
      // 落回滞后带内：维持告警状态，不重置（下次真正回落才算恢复）
      state.add(key)
    }
  }
  check('cpu', snapshot.cpuPercent, th.cpuPercent, 'CPU 使用率')
  if (snapshot.memTotal > 0) {
    check('mem', (snapshot.memUsed / snapshot.memTotal) * 100, th.memPercent, '内存使用率')
  }
  for (const d of snapshot.disks) {
    if (d.total > 0) {
      check(`disk:${d.mount}`, (d.used / d.total) * 100, th.diskPercent, `磁盘 ${d.mount} 使用率`)
    }
  }
  return { fired, state }
}
