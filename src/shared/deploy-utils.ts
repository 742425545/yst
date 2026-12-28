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
