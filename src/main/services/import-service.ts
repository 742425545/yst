import { readFileSync, statSync } from 'fs'
import { basename } from 'path'
import type { ImportSessionsRequest, ImportSessionsResult, ServerConfig } from '@shared/types'
import { configStore } from '../store/config-store'

/**
 * 会话导入服务：
 * - Xshell：解析 .xsh 会话文件（INI 格式，UTF-16 LE 编码；
 *   连接信息在 [CONNECTION]（Host/Port）与 [CONNECTION:AUTHENTICATION]（UserName）段）
 * - FinalShell：解析 connections.json 连接库
 * 密码均为各自加密格式无法安全迁移，导入后统一留空并在备注中提示。
 */
export const importService = {
  /** 执行导入：解析文件 -> 建分组 -> 批量入库 */
  async importSessions(req: ImportSessionsRequest): Promise<ImportSessionsResult> {
    const groupName = req.source === 'xshell' ? 'Xshell 导入' : 'FinalShell 导入'
    const result: ImportSessionsResult = { count: 0, groupName, needPassword: 0, errors: [] }
    const servers: ServerConfig[] = []

    for (const file of req.files) {
      try {
        const st = statSync(file)
        if (st.size > 5 * 1024 * 1024) {
          result.errors.push(`${basename(file)}：文件过大（上限 5MB）`)
          continue
        }
        const content = decodeMaybeUtf16(readFileSync(file)).replace(/^\uFEFF/, '')
        const parsed =
          req.source === 'xshell' ? this.parseXsh(content, basename(file)) : this.parseFinalShell(content)
        if (!parsed.length) {
          result.errors.push(`${basename(file)}：未找到有效连接`)
          continue
        }
        servers.push(...parsed)
      } catch (e) {
        result.errors.push(`${basename(file)}：${e instanceof Error ? e.message : String(e)}`)
      }
    }

    if (servers.length) {
      // 建导入分组（不存在时）
      let group = configStore.getAll().groups.find((g) => g.name === groupName)
      configStore.mutate((d) => {
        if (!group) {
          group = { id: `g-import-${Date.now()}`, name: groupName, order: d.groups.length + 1 }
          d.groups.push(group)
        }
        const now = Date.now()
        for (const s of servers) {
          s.groupId = group.id
          d.servers.push({ ...s, id: `s-${now}-${Math.random().toString(36).slice(2, 8)}` })
        }
      })
      result.count = servers.length
      result.needPassword = servers.length
    }
    return result
  },

  /** 解析 Xshell .xsh：连接信息取 [CONNECTION] 的 Host/Port 与 [CONNECTION:AUTHENTICATION] 的 UserName，名称用文件名 */
  parseXsh(content: string, fileName: string): ServerConfig[] {
    // 段名与键名统一小写比较（Xshell 各版本大小写不严格一致）
    const sections = new Map<string, Map<string, string>>()
    let section = ''
    for (const raw of content.split(/\r?\n/)) {
      const line = raw.trim()
      if (!line || line.startsWith(';') || line.startsWith('#')) continue
      const mSec = line.match(/^\[(.+)\]$/)
      if (mSec) {
        section = mSec[1].toLowerCase()
        if (!sections.has(section)) sections.set(section, new Map())
        continue
      }
      const eq = line.indexOf('=')
      if (eq > 0 && section) sections.get(section)!.set(line.slice(0, eq).trim().toLowerCase(), line.slice(eq + 1).trim())
    }
    const conn = sections.get('connection') ?? sections.get('session')
    const auth = sections.get('connection:authentication')
    const host = conn?.get('host')
    if (!host) return []
    return [
      {
        id: '',
        name: (conn?.get('name') || fileName.replace(/\.xsh$/i, '') || host).slice(0, 100),
        host: host.slice(0, 255),
        port: clampPort(conn?.get('port')),
        username: (auth?.get('username') || conn?.get('username') || 'root').slice(0, 100),
        authMethod: 'password',
        groupId: '',
        remark: 'Xshell 导入（密码未迁移，请编辑补填）',
        createdAt: Date.now(),
        lastConnectedAt: 0
      }
    ]
  },

  /** 解析 FinalShell connections.json：数组，字段 host/ip、port、userName、name、group */
  parseFinalShell(content: string): ServerConfig[] {
    const arr = JSON.parse(content) as unknown
    if (!Array.isArray(arr)) return []
    const out: ServerConfig[] = []
    for (const raw of arr) {
      if (!raw || typeof raw !== 'object') continue
      const item = raw as Record<string, unknown>
      const host = String(item.host ?? item.ip ?? '').trim()
      if (!host) continue
      out.push({
        id: '',
        name: String(item.name ?? host).slice(0, 100),
        host: host.slice(0, 255),
        port: clampPort(item.port),
        username: String(item.userName ?? item.user ?? 'root').slice(0, 100),
        authMethod: 'password',
        groupId: '',
        remark: 'FinalShell 导入（密码未迁移，请编辑补填）',
        createdAt: Date.now(),
        lastConnectedAt: 0
      })
    }
    return out
  }
}

/** 端口归一化：限制在 1..65535，非法值回退 22 */
function clampPort(v: unknown): number {
  const n = Number(v)
  if (!Number.isFinite(n) || n < 1 || n > 65535) return 22
  return Math.floor(n)
}

/** 按字节头识别 UTF-16（Xshell 的 .xsh 是 UTF-16 LE 带字节序），其余按 UTF-8 */
function decodeMaybeUtf16(buf: Buffer): string {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString('utf16le')
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    // 大端：交换字节序后按 LE 解
    const be = Buffer.from(buf.subarray(2))
    return be.swap16().toString('utf16le')
  }
  return buf.toString('utf-8')
}
