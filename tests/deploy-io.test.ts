import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { AppData } from '../src/shared/types'

// config-store 依赖 electron（app.getPath），单测替换成内存实现（__setState 供用例摆放数据）
const state: { data: AppData | null } = { data: null }
vi.mock('../src/main/store/config-store', () => ({
  configStore: {
    getAll: () => state.data,
    mutate: (fn: (d: AppData) => void) => {
      fn(state.data as AppData)
      return state.data as AppData
    }
  }
}))

import { deployIoService } from '../src/main/services/deploy-io-service'

/** 空白应用数据（"另一台机器"的初始状态） */
function emptyData(): AppData {
  return {
    servers: [],
    groups: [],
    quickCommands: [],
    forwards: [],
    credentials: [],
    deployProfiles: [],
    deployGroups: [],
    batchHistory: [],
    settings: {} as AppData['settings']
  }
}

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'yst-deploy-io-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('deploy-io 导出', () => {
  it('导出剔除本机服务器关联，手填主机名保留，命令原样', () => {
    state.data = {
      ...emptyData(),
      servers: [{ id: 'sv-1', name: 'web', host: '1.1.1.1', port: 22, username: 'root', authMethod: 'password', groupId: '', createdAt: 1, lastConnectedAt: 0 }],
      deployGroups: [{ id: 'dg-1', name: '电商', order: 1 }],
      deployProfiles: [
        {
          id: 'dp-1', name: '前台发布', serverId: 'sv-1', groupId: 'dg-1',
          steps: [
            { id: 's-1', type: 'upload', name: '上传', enabled: true, localPaths: ['C:/a.zip'], remotePath: '/tmp', serverIds: ['sv-1', 'inner-host'] },
            { id: 's-2', type: 'remoteCmd', name: '重启', enabled: true, remoteCommand: 'systemctl restart web' }
          ],
          createdAt: 1, updatedAt: 1, lastRunAt: 1, lastRunResult: 'done'
        }
      ]
    }
    const file = join(dir, 'a.yst-deploy.json')
    const r = deployIoService.exportToFile({ filePath: file, profileIds: ['dp-1'] })
    expect(r.count).toBe(1)
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    expect(parsed.kind).toBe('yst-deploy-export')
    expect(parsed.profiles[0].groupName).toBe('电商')
    // 本机服务器 ID 剔除、手填主机名保留；命令原样
    expect(parsed.profiles[0].steps[0].serverIds).toEqual(['inner-host'])
    expect(parsed.profiles[0].steps[1].remoteCommand).toBe('systemctl restart web')
  })

  it('导出不存在的方案抛错', () => {
    state.data = emptyData()
    expect(() => deployIoService.exportToFile({ filePath: join(dir, 'x.json'), profileIds: ['nope'] })).toThrow()
  })
})

describe('deploy-io 导入', () => {
  it('导出→导入往返：方案回来、分组按名合并、主服务器留空、步骤 id 重新生成', () => {
    // 机器 A：导出
    state.data = {
      ...emptyData(),
      servers: [{ id: 'sv-1', name: 'web', host: '1.1.1.1', port: 22, username: 'root', authMethod: 'password', groupId: '', createdAt: 1, lastConnectedAt: 0 }],
      deployGroups: [{ id: 'dg-1', name: '电商', order: 1 }],
      deployProfiles: [
        {
          id: 'dp-1', name: '前台发布', serverId: 'sv-1', groupId: 'dg-1',
          steps: [{ id: 's-1', type: 'remoteCmd', name: '重启', enabled: true, remoteCommand: 'systemctl restart web', serverIds: ['inner-host'] }],
          createdAt: 1, updatedAt: 1, lastRunAt: 1
        }
      ]
    }
    const file = join(dir, 'a.yst-deploy.json')
    deployIoService.exportToFile({ filePath: file, profileIds: ['dp-1'] })

    // 机器 B：已有一个同名分组 + 一台自己的服务器，导入
    state.data = {
      ...emptyData(),
      servers: [{ id: 'sv-b', name: '新机器', host: '2.2.2.2', port: 22, username: 'root', authMethod: 'password', groupId: '', createdAt: 1, lastConnectedAt: 0 }],
      deployGroups: [{ id: 'dg-b', name: '电商', order: 1 }]
    }
    const r = deployIoService.importFromFiles({ files: [file] })
    expect(r.errors).toEqual([])
    expect(r.imported).toHaveLength(1)
    const p = state.data!.deployProfiles[0]
    expect(p.name).toBe('前台发布')
    expect(p.serverId).toBe('')
    expect(p.groupId).toBe('dg-b') // 分组按名称合并，不新建
    expect(p.steps[0].id).not.toBe('s-1') // 步骤 id 重新生成
    expect(p.steps[0].remoteCommand).toBe('systemctl restart web')
    expect(p.steps[0].serverIds).toEqual(['inner-host']) // 手填主机名原样
    expect(p.lastRunAt).toBe(0)
  })

  it('同名方案自动加序号后缀，不覆盖已有数据', () => {
    state.data = {
      ...emptyData(),
      deployProfiles: [
        { id: 'dp-0', name: '前台发布', serverId: '', groupId: '', steps: [], createdAt: 1, updatedAt: 1, lastRunAt: 0 },
        { id: 'dp-0b', name: '前台发布-2', serverId: '', groupId: '', steps: [], createdAt: 1, updatedAt: 1, lastRunAt: 0 }
      ]
    }
    const file = join(dir, 'b.yst-deploy.json')
    writeFileSync(file, JSON.stringify({
      kind: 'yst-deploy-export', version: 1, exportedAt: 1,
      profiles: [{ name: '前台发布', groupName: '', steps: [{ id: 'x', type: 'probe', name: 'p', enabled: true }] }]
    }), 'utf8')
    const r = deployIoService.importFromFiles({ files: [file] })
    expect(r.imported[0].name).toBe('前台发布-3')
    expect(r.imported[0].renamedFrom).toBe('前台发布')
    expect(state.data!.deployProfiles).toHaveLength(3) // 原有 2 条未被动过
  })

  it('非导出格式 / 坏条目文件报错误但不阻断好文件导入', () => {
    state.data = emptyData()
    const bad = join(dir, 'bad.json')
    writeFileSync(bad, JSON.stringify({ hello: 1 }), 'utf8')
    const badStep = join(dir, 'bad-step.json')
    writeFileSync(badStep, JSON.stringify({
      kind: 'yst-deploy-export', version: 1, exportedAt: 1,
      profiles: [
        { name: '坏步骤', groupName: '', steps: [{ id: 'x', type: 'rm-rf', name: 'n', enabled: true }] },
        { name: '好方案', groupName: '', steps: [{ id: 'y', type: 'localCmd', name: '构建', enabled: true, command: 'npm run build' }] }
      ]
    }), 'utf8')
    const r = deployIoService.importFromFiles({ files: [bad, badStep] })
    expect(r.imported.map((x) => x.name)).toEqual(['好方案'])
    expect(r.errors).toHaveLength(2)
    expect(state.data!.deployProfiles).toHaveLength(1)
  })

  it('文件里不存在同名分组时新建分组', () => {
    state.data = emptyData()
    const file = join(dir, 'c.yst-deploy.json')
    writeFileSync(file, JSON.stringify({
      kind: 'yst-deploy-export', version: 1, exportedAt: 1,
      profiles: [{ name: '监控', groupName: '新分组', steps: [] }]
    }), 'utf8')
    deployIoService.importFromFiles({ files: [file] })
    expect(state.data!.deployGroups).toEqual([{ id: expect.any(String), name: '新分组', order: 1 }])
    expect(state.data!.deployProfiles[0].groupId).toBe(state.data!.deployGroups[0].id)
  })
})
