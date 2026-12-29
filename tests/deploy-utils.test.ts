import { describe, expect, it } from 'vitest'
import {
  decodeLocalChunk,
  interpolate,
  migrateDeployGroups,
  shellQuote
} from '../src/shared/deploy-utils'

describe('interpolate 占位符插值', () => {
  it('替换已知变量', () => {
    const out = interpolate('docker cp {remoteFile} web:/app', { remoteFile: '/tmp/yst-deploy/a.jar' })
    expect(out).toBe('docker cp /tmp/yst-deploy/a.jar web:/app')
  })

  it('多个变量与重复出现', () => {
    const out = interpolate('{fileName} -> {fileName}', { fileName: 'app.jar' })
    expect(out).toBe('app.jar -> app.jar')
  })

  it('未知占位符原样保留', () => {
    const out = interpolate('echo {nope} {fileName}', { fileName: 'x' })
    expect(out).toBe('echo {nope} x')
  })

  it('无占位符的文本不受影响', () => {
    expect(interpolate('docker restart web', {})).toBe('docker restart web')
  })

  it('花括号内非单词字符的不处理', () => {
    expect(interpolate('a {1+1} b', {})).toBe('a {1+1} b')
  })
})

describe('shellQuote 远程参数转义', () => {
  it('普通路径加单引号', () => {
    expect(shellQuote('/opt/deploy.sh')).toBe(`'/opt/deploy.sh'`)
  })

  it('含单引号的路径正确转义', () => {
    expect(shellQuote("it's")).toBe(`'it'\\''s'`)
  })

  it('空串输出一对单引号', () => {
    expect(shellQuote('')).toBe(`''`)
  })
})

describe('decodeLocalChunk 本地命令输出解码', () => {
  it('UTF-8 输出原样返回', () => {
    expect(decodeLocalChunk(Buffer.from('单元模块 [INFO] BUILD SUCCESS', 'utf8'))).toBe(
      '单元模块 [INFO] BUILD SUCCESS'
    )
  })
  it('GBK 输出回退按 GBK 解码（Windows 中文系统 mvn 输出场景）', () => {
    // "单元模块" 的 GBK 字节序列
    expect(decodeLocalChunk(Buffer.from([0xb5, 0xa5, 0xd4, 0xaa, 0xc4, 0xa3, 0xbf, 0xe9]))).toBe('单元模块')
  })
  it('纯 ASCII 输出不受影响', () => {
    expect(decodeLocalChunk(Buffer.from('[INFO] Reactor Summary:', 'ascii'))).toBe('[INFO] Reactor Summary:')
  })
})

describe('migrateDeployGroups 部署分组迁移', () => {
  const serverGroups = [
    { id: 'sg1', name: '生产环境', order: 0 },
    { id: 'sg2', name: '测试环境', order: 1 }
  ]

  it('方案引用的服务器分组被复制为部署分组（同 id/name/order）', () => {
    const out = migrateDeployGroups([{ groupId: 'sg1' }], [], serverGroups)
    expect(out).toEqual([{ id: 'sg1', name: '生产环境', order: 0 }])
  })

  it('只复制仍被引用且部署分组里没有的', () => {
    const out = migrateDeployGroups(
      [{ groupId: 'sg1' }, { groupId: 'sg1' }, { groupId: '' }],
      [{ id: 'sg2', name: '测试环境-已独立', order: 5 }],
      serverGroups
    )
    // sg1 补进来；sg2 已在部署分组中，不覆盖既有内容；未分组（''）不处理
    expect(out).toHaveLength(2)
    expect(out.find((g) => g.id === 'sg1')).toEqual({ id: 'sg1', name: '生产环境', order: 0 })
    expect(out.find((g) => g.id === 'sg2')?.name).toBe('测试环境-已独立')
  })

  it('引用不存在的分组 ID（悬空引用）不动，展示时归未分组', () => {
    const out = migrateDeployGroups([{ groupId: 'gone' }], [], serverGroups)
    expect(out).toEqual([])
  })

  it('无需迁移时原样返回（不产生新数组引用问题）', () => {
    const existing = [{ id: 'dg1', name: '电商平台', order: 0 }]
    expect(migrateDeployGroups([{ groupId: 'dg1' }], existing, serverGroups)).toBe(existing)
  })
})
