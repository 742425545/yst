import { describe, expect, it } from 'vitest'
import { evaluateAlerts, RECOVER_MARGIN } from '../src/main/services/monitor-alert'
import type { MonitorSnapshot } from '../src/shared/types'

function snap(over: Partial<MonitorSnapshot> = {}): MonitorSnapshot {
  return {
    serverId: 's1',
    timestamp: Date.now(),
    cpuPercent: 10,
    memTotal: 1000,
    memUsed: 500,
    swapTotal: 0,
    swapUsed: 0,
    load1: 0,
    load5: 0,
    load15: 0,
    uptimeSec: 100,
    disks: [{ mount: '/', total: 1000, used: 500 }],
    networks: [],
    ...over
  }
}

const th = { cpuPercent: 90, memPercent: 90, diskPercent: 90 }

describe('evaluateAlerts 阈值触发', () => {
  it('越过阈值触发一次，持续超高不重复', () => {
    const r1 = evaluateAlerts(snap({ cpuPercent: 95 }), th, new Set())
    expect(r1.fired.map((f) => f.key)).toEqual(['cpu'])
    const r2 = evaluateAlerts(snap({ cpuPercent: 99 }), th, r1.state)
    expect(r2.fired).toHaveLength(0)
    expect(r2.state.has('cpu')).toBe(true)
  })

  it('恰好等于阈值也算越线', () => {
    const r = evaluateAlerts(snap({ cpuPercent: 90 }), th, new Set())
    expect(r.fired.map((f) => f.key)).toEqual(['cpu'])
  })

  it('内存按 used/total 百分比计算', () => {
    const r = evaluateAlerts(snap({ memUsed: 950 }), th, new Set())
    expect(r.fired.map((f) => f.key)).toEqual(['mem'])
    expect(r.fired[0].text).toContain('95.0%')
  })

  it('磁盘逐挂载点独立告警', () => {
    const s = snap({ disks: [{ mount: '/', total: 1000, used: 500 }, { mount: '/data', total: 1000, used: 990 }] })
    const r = evaluateAlerts(s, th, new Set())
    expect(r.fired.map((f) => f.key)).toEqual(['disk:/data'])
  })

  it('多项同时越线合并为一批', () => {
    const r = evaluateAlerts(snap({ cpuPercent: 95, memUsed: 980 }), th, new Set())
    expect(r.fired.map((f) => f.key)).toEqual(['cpu', 'mem'])
  })

  it('阈值 0 表示该项不检查', () => {
    const r = evaluateAlerts(snap({ cpuPercent: 99, memUsed: 999 }), { cpuPercent: 0, memPercent: 0, diskPercent: 0 }, new Set())
    expect(r.fired).toHaveLength(0)
    expect(r.state.size).toBe(0)
  })
})

describe('evaluateAlerts 恢复滞后', () => {
  it('小幅回落（阈值-5 以内）不恢复，再次越线不重复提醒', () => {
    const r1 = evaluateAlerts(snap({ cpuPercent: 95 }), th, new Set())
    const r2 = evaluateAlerts(snap({ cpuPercent: 88 }), th, r1.state) // 88 > 90-5
    expect(r2.fired).toHaveLength(0)
    expect(r2.state.has('cpu')).toBe(true)
    const r3 = evaluateAlerts(snap({ cpuPercent: 92 }), th, r2.state)
    expect(r3.fired).toHaveLength(0) // 还在告警中
  })

  it('回落超过滞后带才算恢复，之后再次越线重新提醒', () => {
    const r1 = evaluateAlerts(snap({ cpuPercent: 95 }), th, new Set())
    const r2 = evaluateAlerts(snap({ cpuPercent: 90 - RECOVER_MARGIN }), th, r1.state) // 恰好恢复线
    expect(r2.state.has('cpu')).toBe(false)
    const r3 = evaluateAlerts(snap({ cpuPercent: 93 }), th, r2.state)
    expect(r3.fired.map((f) => f.key)).toEqual(['cpu'])
  })

  it('磁盘回落按各挂载点独立恢复', () => {
    const s1 = snap({ disks: [{ mount: '/', total: 1000, used: 990 }, { mount: '/data', total: 1000, used: 990 }] })
    const r1 = evaluateAlerts(s1, th, new Set())
    expect(r1.fired).toHaveLength(2)
    const s2 = snap({ disks: [{ mount: '/', total: 1000, used: 400 }, { mount: '/data', total: 1000, used: 950 }] })
    const r2 = evaluateAlerts(s2, th, r1.state)
    expect(r2.state.has('disk:/')).toBe(false)
    expect(r2.state.has('disk:/data')).toBe(true)
    expect(r2.fired).toHaveLength(0)
  })
})
