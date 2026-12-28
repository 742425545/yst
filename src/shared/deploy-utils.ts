import type { DeployGroup, DeployProfile, ServerGroup } from './types'

/**
 * 快速部署的纯函数工具（主/渲染进程共用）：
 * 占位符插值、shell 参数转义、本地输出解码、部署分组迁移。
 */

/** 插值变量集合 */
export interface InterpolateVars {
  [key: string]: string
}

/**
 * 占位符插值：把模板里的 {name} 替换为变量值。
 * 未知的占位符原样保留（便于发现拼写错误），不支持的语法不动。
 */
export function interpolate(tpl: string, vars: InterpolateVars): string {
  return tpl.replace(/\{(\w+)\}/g, (m, key: string) => (key in vars ? vars[key] : m))
}

/**
 * 远端命令模板插值：对 shellKeys 里的变量按上下文做 shell 安全转义，
 * 防止文件名里的空格/分号/引号被当成命令语法（注入）。
 * - 模板里写成 '...' 包裹时只转义单引号
 * - 写成 "..." 包裹时转义双引号/反斜杠/$/反引号
 * - 未加引号时自动用单引号整体包裹
 */
export function interpolateCommand(tpl: string, vars: InterpolateVars, shellKeys: readonly string[]): string {
  const safeKeys = new Set(shellKeys)
  return tpl.replace(/\{(\w+)\}/g, (match, key: string, offset: number, full: string) => {
    if (!(key in vars)) return match
    const value = vars[key]
    if (!safeKeys.has(key)) return value
    const before = offset > 0 ? full[offset - 1] : ''
    const after = offset + match.length < full.length ? full[offset + match.length] : ''
    if (before === "'" && after === "'") return value.replace(/'/g, `'\\''`)
    if (before === '"' && after === '"') return value.replace(/[\\"$`]/g, '\\$&')
    return shellQuote(value)
  })
}

/** 拼接远程 shell 单引号安全参数（内部单引号转义为 '\''） */
export function shellQuote(s: string): string {
  return `'` + s.replace(/'/g, `'\\''`) + `'`
}

/** 生成步骤 ID */
export function newStepId(): string {
  return `s-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
}

/**
 * 解码本地命令输出：Windows 中文系统的命令行（mvn/npm 脚本等）多输出 GBK，
 * 按 UTF-8 试解出现替换字符（U+FFFD）时回退按 GBK 解码，避免中文乱码。
 * 参数用 Uint8Array（Buffer 是其子类）：shared 模块同时被主/渲染进程使用，渲染层无 Buffer。
 */
export function decodeLocalChunk(buf: Uint8Array): string {
  const utf8 = new TextDecoder('utf-8').decode(buf)
  if (!utf8.includes('\uFFFD')) return utf8
  try {
    return new TextDecoder('gbk').decode(buf)
  } catch {
    return utf8 // 运行时不支持 GBK 解码则保持 UTF-8 原样
  }
}

/** 拼接字节数组 */
function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (!a.length) return b
  if (!b.length) return a
  const out = new Uint8Array(a.length + b.length)
  out.set(a, 0)
  out.set(b, a.length)
  return out
}

/** 判断尾部字节是否是一个被截断的合法 UTF-8 多字节字符前缀 */
function isIncompleteUtf8Tail(tail: Uint8Array): boolean {
  if (!tail.length || tail.length > 3) return false
  const first = tail[0]
  let need = 0
  if (first >= 0xc2 && first <= 0xdf) need = 2
  else if (first >= 0xe0 && first <= 0xef) need = 3
  else if (first >= 0xf0 && first <= 0xf4) need = 4
  else return false
  if (tail.length >= need) return false
  for (let i = 1; i < tail.length; i++) {
    if ((tail[i] & 0xc0) !== 0x80) return false
  }
  return true
}

/**
 * 本地命令输出增量解码器：跨 chunk 正确解码 UTF-8（含把被块边界截断的多字节字符留到下一块），
 * 首次发现非法 UTF-8 序列时整体切换为 GBK 流式解码。
 * 纯 Web API（TextDecoder），主/渲染进程均可使用。
 */
export class LocalOutputDecoder {
  private pending: Uint8Array = new Uint8Array(0)
  private gbk: TextDecoder | null = null

  feed(buf: Uint8Array): string {
    if (this.gbk) return this.gbk.decode(buf, { stream: true })
    const all = concatBytes(this.pending, buf)
    this.pending = new Uint8Array(0)
    if (!all.length) return ''
    const maxCut = Math.min(3, all.length)
    for (let k = 0; k <= maxCut; k++) {
      const cut = all.length - k
      try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(all.subarray(0, cut))
        if (k === 0) return text
        if (isIncompleteUtf8Tail(all.subarray(cut))) {
          this.pending = all.slice(cut)
          return text
        }
      } catch {
        /* 继续尝试更短前缀 */
      }
    }
    // 非 UTF-8：切换 GBK 并解码已缓存的全部字节
    try {
      this.gbk = new TextDecoder('gbk')
      return this.gbk.decode(all, { stream: true })
    } catch {
      return new TextDecoder('utf-8').decode(all)
    }
  }

  /** 结束输入：输出残余字节（不完整字符/GBK 缓冲） */
  end(): string {
    if (this.gbk) return this.gbk.decode()
    const rest = this.pending
    this.pending = new Uint8Array(0)
    if (!rest.length) return ''
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(rest)
    } catch {
      try {
        return new TextDecoder('gbk').decode(rest)
      } catch {
        return ''
      }
    }
  }
}

/**
 * 部署分组一次性迁移：旧版方案的 groupId 直接引用服务器分组，
 * 拆分独立分组体系时，把方案仍引用、且部署分组里还没有的同名服务器分组
 * 复制为部署分组（沿用原 id/order，方案无需改动，服务器分组后续变更也不再互相影响）。
 * 返回迁移后的分组列表；引用不存在分组的方案不动（展示时归入未分组）。
 */
export function migrateDeployGroups(
  profiles: Pick<DeployProfile, 'groupId'>[],
  deployGroups: DeployGroup[],
  serverGroups: ServerGroup[]
): DeployGroup[] {
  const have = new Set(deployGroups.map((g) => g.id))
  const need = new Set(
    profiles.map((p) => p.groupId).filter((id) => id && !have.has(id) && serverGroups.some((g) => g.id === id))
  )
  if (!need.size) return deployGroups
  return [...deployGroups, ...serverGroups.filter((g) => need.has(g.id)).map((g) => ({ ...g }))]
}
