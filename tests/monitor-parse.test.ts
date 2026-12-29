import { describe, expect, it } from 'vitest'
import { parseMonitorOutput } from '../src/main/services/monitor-parse'

describe('parseMonitorOutput 磁盘解析', () => {
  it('挂载点含空格时完整还原，且过滤伪文件系统', () => {
    const output = [
      '===YST_DF===',
      '/dev/sda1 1000 500 500 50% /mnt/my drive',
      'tmpfs 100 0 100 0% /run',
      '===YST_NET===',
      '===YST_END==='
    ].join('\n')
    const { snapshot } = parseMonitorOutput('srv', output, null)
    expect(snapshot.disks).toEqual([{ mount: '/mnt/my drive', total: 1000, used: 500 }])
  })

  it('缺少结束标记或分节时仍不抛错（解析为空快照）', () => {
    const { snapshot } = parseMonitorOutput('srv', '', null)
    expect(snapshot.cpuPercent).toBe(0)
    expect(snapshot.disks).toEqual([])
  })
})
