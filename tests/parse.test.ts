import { describe, expect, it } from 'vitest'
import { parseCpu, parseMonitorOutput } from '../src/main/services/monitor-parse'
import { modeToRwx } from '../src/main/services/fs-utils'

/** 构造一份与采集脚本输出同构的样例 */
const SAMPLE = [
  '===YST_CPU_A===',
  'cpu  1000 0 500 5000 100 0 0 0',
  'cpu  1200 0 560 5100 100 0 0 0',
  '===YST_MEM===',
  'MemTotal:       16384000 kB',
  'MemAvailable:    8192000 kB',
  'SwapTotal:       2097152 kB',
  'SwapFree:        1048576 kB',
  '===YST_LOAD===',
  '0.10 0.20 0.30 1/500 12345',
  '===YST_UP===',
  '123456.78',
  '===YST_DF===',
  '/dev/sda1 51000000000 25000000000 26000000000 50% /',
  'tmpfs 1000000 0 1000000 0% /dev/shm',
  'overlay 999 1 998 1% /var/lib/docker/overlay2/x/merged',
  '/dev/sdb1 1000000000 900000000 100000000 90% /data',
  '===YST_NET===',
  'Inter-|   Receive                                                |  Transmit',
  ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
  '  eth0: 1234567890 10000    0    0    0     0          0         0  987654321 20000    0    0    0     0       0          0',
  '    lo:      100      2    0    0    0     0          0         0        100     2    0    0    0     0       0          0',
  '===YST_END==='
].join('\n')

describe('parseCpu', () => {
  it('解析总时间与空闲时间（idle+iowait）', () => {
    const [total, idle] = parseCpu('cpu  1000 0 500 5000 100 0 0 0')
    expect(total).toBe(6600)
    expect(idle).toBe(5100)
  })
})

describe('parseMonitorOutput', () => {
  it('完整解析：CPU 差值 / 内存 kB 转字节 / 负载 / 磁盘过滤伪系统', () => {
    const { snapshot } = parseMonitorOutput('srv-1', SAMPLE, null)
    // CPU：total 6600->6960(dt=360)，idle 5100->5200(di=100) -> (360-100)/360 ≈ 72.2%
    expect(snapshot.cpuPercent).toBe(72.2)
    expect(snapshot.memTotal).toBe(16384000 * 1024)
    expect(snapshot.memUsed).toBe(16384000 * 1024 - 8192000 * 1024)
    expect(snapshot.swapUsed).toBe(2097152 * 1024 - 1048576 * 1024)
    expect(snapshot.load1).toBe(0.1)
    expect(snapshot.load15).toBe(0.3)
    expect(snapshot.uptimeSec).toBeCloseTo(123456.78)
    // tmpfs / overlay（docker 伪挂载）被过滤
    expect(snapshot.disks.map((d) => d.mount)).toEqual(['/', '/data'])
    // 首次无上次快照 -> 不产出速率
    expect(snapshot.networks).toEqual([])
  })

  it('网卡速率：基于上次快照差值，lo 排除', () => {
    const first = parseMonitorOutput('srv-1', SAMPLE, null)
    // 模拟 2 秒后再次采集（网卡字节 +2000）
    const sample2 = SAMPLE.replace('1234567890', '1234570000').replace('987654321', '987655321')
    const { snapshot } = parseMonitorOutput('srv-1', sample2, {
      net: first.netSnapshot.net,
      at: first.netSnapshot.at - 2000
    })
    const eth0 = snapshot.networks.find((n) => n.name === 'eth0')
    expect(eth0).toBeTruthy()
    // rx 差 2000 字节 / 约 2 秒 -> 1000 B/s（容差覆盖两帧调用间隔）
    expect(Math.abs(eth0!.rxBytesPerSec - 1000)).toBeLessThan(80)
    expect(Math.abs(eth0!.txBytesPerSec - 500)).toBeLessThan(40)
    expect(snapshot.networks.find((n) => n.name === 'lo')).toBeUndefined()
  })
})

describe('modeToRwx', () => {
  it('常规权限映射', () => {
    expect(modeToRwx(0o755)).toBe('rwxr-xr-x')
    expect(modeToRwx(0o644)).toBe('rw-r--r--')
    expect(modeToRwx(0o600)).toBe('rw-------')
    expect(modeToRwx(0o777)).toBe('rwxrwxrwx')
    expect(modeToRwx(0)).toBe('---------')
  })
})
