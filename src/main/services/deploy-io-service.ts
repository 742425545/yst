import { readFileSync, writeFileSync } from 'fs'
import { basename } from 'path'
import type {
  AppData,
  DeployExportFile,
  DeployExportProfile,
  DeployExportRequest,
  DeployExportResult,
  DeployGroup,
  DeployImportRequest,
  DeployImportResult,
  DeployImportedProfile,
  DeployProfile,
  DeployStep,
  DeployStepType
} from '@shared/types'
import { newStepId } from '@shared/deploy-utils'
import { configStore } from '../store/config-store'

/** 导出文件当前版本 */
const EXPORT_VERSION = 1

/** 合法的步骤类型（导入校验用，防手改文件注入未知类型导致运行时崩溃） */
const STEP_TYPES: readonly DeployStepType[] = ['localCmd', 'upload', 'remoteCmd', 'probe']

/**
 * 部署方案导入导出服务：
 * - 导出：方案按纯配置写 JSON（.yst-deploy.json）——剔除主服务器与步骤里指向本机服务器的目标，
 *   不含任何凭据；步骤命令、手填内网主机名（跳板机中转场景）原样保留
 * - 导入：只新增不覆盖（同名方案自动加序号后缀），分组按名称合并（不存在则新建），
 *   步骤 id 重新生成；主服务器留空，用户在编辑器里选定后即可部署
 */
export const deployIoService = {
  /** 导出指定方案到文件（保存路径由渲染层经系统对话框选好） */
  exportToFile(req: DeployExportRequest): DeployExportResult {
    const data = configStore.getAll()
    const wanted = new Set(req.profileIds)
    // 本机服务器 ID 集合：导出时用于剔除步骤里的服务器目标（剩下的即手填主机名）
    const serverIds = new Set(data.servers.map((s) => s.id))
    const profiles = data.deployProfiles.filter((p) => wanted.has(p.id))
    if (!profiles.length) throw new Error('未找到要导出的方案')
    const file: DeployExportFile = {
      kind: 'yst-deploy-export',
      version: EXPORT_VERSION,
      exportedAt: Date.now(),
      profiles: profiles.map((p) => toExportEntry(p, data.deployGroups, serverIds))
    }
    writeFileSync(req.filePath, JSON.stringify(file, null, 2), 'utf8')
    return { count: file.profiles.length }
  },

  /** 导入文件（路径由渲染层经系统对话框选好，可多选）：先解析全部文件再一次性落库 */
  importFromFiles(req: DeployImportRequest): DeployImportResult {
    const imported: DeployImportedProfile[] = []
    const errors: string[] = []
    const entries: DeployExportProfile[] = []
    for (const file of req.files) {
      try {
        const parsed = parseFile(file)
        entries.push(...parsed.entries)
        errors.push(...parsed.errors.map((msg) => `${basename(file)}：${msg}`))
      } catch (e) {
        errors.push(`${basename(file)}：${e instanceof Error ? e.message : String(e)}`)
      }
    }
    if (!entries.length) return { data: configStore.getAll(), imported, errors }
    const data = configStore.mutate((d) => {
      for (const entry of entries) {
        // parseFile 已校验过结构，这里只做无抛错的映射落库
        const p = buildProfile(entry, d)
        d.deployProfiles.push(p)
        imported.push({ id: p.id, name: p.name, ...(p.name !== entry.name ? { renamedFrom: entry.name } : {}) })
      }
    })
    return { data, imported, errors }
  }
}

/** 单个方案转导出条目：带出分组名；步骤里指向本机服务器的目标剔除，其余（手填主机名）保留 */
function toExportEntry(
  p: DeployProfile,
  groups: DeployGroup[],
  serverIds: Set<string>
): DeployExportProfile {
  return {
    name: p.name,
    groupName: groups.find((g) => g.id === p.groupId)?.name ?? '',
    steps: p.steps.map((s) => {
      // 剔除指向本机服务器的目标；剔空则还原为"跟随方案主服务器"的缺省语义（不序列化）
      const rest = (s.serverIds ?? []).filter((id) => !serverIds.has(id))
      return { ...s, serverIds: rest.length ? rest : undefined }
    })
  }
}

/** 读单个导出文件并校验清洗（文件级错误抛出；条目级错误跳过该条不阻断其余） */
function parseFile(file: string): { entries: DeployExportProfile[]; errors: string[] } {
  const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<DeployExportFile>
  if (raw.kind !== 'yst-deploy-export') throw new Error('不是 YSTerm 部署方案导出文件')
  if (raw.version !== EXPORT_VERSION) throw new Error(`不支持的格式版本 ${String(raw.version)}`)
  if (!Array.isArray(raw.profiles) || !raw.profiles.length) throw new Error('文件里没有方案')
  const entries: DeployExportProfile[] = []
  const errors: string[] = []
  raw.profiles.forEach((entry, i) => {
    // 名称/分组名在此清洗归一（trim、兜非字符串），下游构造直接用不再重复防御
    const name = typeof entry?.name === 'string' ? entry.name.trim() : ''
    const label = name || `第 ${i + 1} 条`
    if (!name || !Array.isArray(entry.steps)) {
      errors.push(`「${label}」结构不完整，已跳过`)
      return
    }
    if (entry.steps.some((s) => !STEP_TYPES.includes(s?.type))) {
      errors.push(`「${label}」含未知步骤类型，已跳过`)
      return
    }
    const groupName = typeof entry.groupName === 'string' ? entry.groupName.trim() : ''
    entries.push({ name, groupName, steps: entry.steps })
  })
  return { entries, errors }
}

/** 导出条目转落库方案：分组按名合并/新建、同名自动加序号后缀、步骤 id 重新生成、主服务器留空 */
function buildProfile(entry: DeployExportProfile, d: AppData): DeployProfile {
  const now = Date.now()
  let groupId = ''
  const groupName = entry.groupName
  if (groupName) {
    const existed = d.deployGroups.find((g) => g.name === groupName)
    if (existed) groupId = existed.id
    else {
      const ng: DeployGroup = {
        id: `dg-${now}-${Math.random().toString(36).slice(2, 6)}`,
        name: groupName,
        order: Math.max(0, ...d.deployGroups.map((g) => g.order)) + 1
      }
      d.deployGroups.push(ng)
      groupId = ng.id
    }
  }
  // 同名去重：取最小可用序号后缀（名称-2、名称-3…）；多文件同原名也依次错开
  let name = entry.name
  if (d.deployProfiles.some((p) => p.name === name)) {
    let i = 2
    while (d.deployProfiles.some((p) => p.name === `${entry.name}-${i}`)) i++
    name = `${entry.name}-${i}`
  }
  const steps: DeployStep[] = entry.steps.map((s) => ({
    ...s,
    id: newStepId(),
    enabled: s.enabled !== false
  }))
  return {
    id: `d-${now}-${Math.random().toString(36).slice(2, 6)}`,
    name,
    serverId: '',
    groupId,
    steps,
    createdAt: now,
    updatedAt: now,
    lastRunAt: 0
  }
}
