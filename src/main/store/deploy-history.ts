import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { app } from 'electron'
import { dirname, join } from 'path'
import type { DeployLastRunRecord } from '@shared/types'

/**
 * 部署历史持久化：userData/deploy-history.json，每方案只保留最近一次运行的事件流。
 * 应用重启后部署中心仍能回放上次的时间线与日志；事件数与序列化体积有双重上限，
 * 超限时从最旧的事件开始丢弃（保留结局事件）。
 */
const MAX_EVENTS = 500
const MAX_BYTES = 512 * 1024

class DeployHistoryStore {
  private get file(): string {
    return join(app.getPath('userData'), 'deploy-history.json')
  }

  /** 全部记录（profileId -> 最近一次运行）；解析失败留档备份，避免下一次保存把损坏文件覆盖得无迹可寻 */
  load(): Record<string, DeployLastRunRecord> {
    try {
      const text = readFileSync(this.file, 'utf8').replace(/^\uFEFF/, '')
      const raw = JSON.parse(text) as Record<string, DeployLastRunRecord>
      return raw && typeof raw === 'object' ? raw : {}
    } catch (e) {
      if (e instanceof SyntaxError) {
        try {
          renameSync(this.file, `${this.file}.corrupt-${Date.now()}`)
        } catch {
          /* 改名失败忽略 */
        }
      }
      return {}
    }
  }

  /** 覆盖保存某方案的最近一次运行（裁剪超限事件后原子落盘） */
  save(record: DeployLastRunRecord): void {
    const all = this.load()
    all[record.profileId] = this.trim(record)
    this.flush(all)
  }

  /** 删除方案的记录（方案删除时清理，避免孤儿数据） */
  remove(profileId: string): void {
    const all = this.load()
    if (!(profileId in all)) return
    delete all[profileId]
    this.flush(all)
  }

  private flush(all: Record<string, DeployLastRunRecord>): void {
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      const tmp = `${this.file}.tmp`
      writeFileSync(tmp, JSON.stringify(all), 'utf8')
      renameSync(tmp, this.file)
    } catch {
      /* 写盘失败不影响部署本身 */
    }
  }

  /** 事件数与序列化体积双重上限：先截最近 MAX_EVENTS 条，仍超则对半丢最旧的 */
  private trim(record: DeployLastRunRecord): DeployLastRunRecord {
    let events = record.events.slice(-MAX_EVENTS)
    while (events.length > 20 && JSON.stringify({ ...record, events }).length > MAX_BYTES) {
      events = events.slice(-Math.ceil(events.length / 2))
    }
    return { ...record, events }
  }
}

export const deployHistory = new DeployHistoryStore()
