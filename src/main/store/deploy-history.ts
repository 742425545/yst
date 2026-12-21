import { readFileSync, writeFileSync } from 'fs'
import { app } from 'electron'
import { join } from 'path'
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

  /** 全部记录（profileId -> 最近一次运行） */
  load(): Record<string, DeployLastRunRecord> {
    try {
      return JSON.parse(readFileSync(this.file, 'utf8')) as Record<string, DeployLastRunRecord>
    } catch {
      return {}
    }
  }

  /** 覆盖保存某方案的最近一次运行（裁剪超限事件后落盘） */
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
      writeFileSync(this.file, JSON.stringify(all), 'utf8')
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
