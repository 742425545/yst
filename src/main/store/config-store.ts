import { app } from 'electron'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { join } from 'path'
import type { AppData, AppSettings } from '@shared/types'
import { migrateDeployGroups } from '@shared/deploy-utils'

/**
 * 应用配置持久化：userData/config.json
 * 写入做了 300ms 防抖，避免频繁改动时反复落盘。
 */
class ConfigStore {
  private data: AppData | null = null
  private saveTimer: NodeJS.Timeout | null = null
  private readonly file: string

  constructor() {
    // E2E 自测模式（YST_E2E=1）使用独立配置文件：
    // 自测脚本会整体覆盖 servers/forwards，与真实配置共用文件会毁掉用户数据（已发生过事故）
    this.file = join(app.getPath('userData'), process.env.YST_E2E ? 'config.e2e.json' : 'config.json')
  }

  /** 默认配置（首次启动） */
  private static defaults(): AppData {
    const settings: AppSettings = {
      uiTheme: 'dark',
      fontFamily: 'Cascadia Mono, Consolas, Courier New, monospace',
      fontSize: 14,
      terminalTheme: 'dark',
      cursorStyle: 'block',
      copyOnSelect: false,
      downloadDir: app.getPath('downloads'),
      transferConcurrency: 3,
      keepaliveInterval: 30,
      autoReconnect: true,
      restoreTabs: true,
      notifyOnDone: true,
      alertEnabled: true,
      alertCpuPercent: 90,
      alertMemPercent: 90,
      alertDiskPercent: 90,
      aiEnabled: false,
      aiBaseUrl: '',
      aiModel: '',
      aiSystemPrompt: ''
    }
    return {
      servers: [],
      groups: [],
      quickCommands: [],
      forwards: [],
      credentials: [],
      deployProfiles: [],
      deployGroups: [],
      batchHistory: [],
      settings
    }
  }

  /** 读取全部配置（懒加载，进程内缓存） */
  getAll(): AppData {
    if (this.data) return this.data
    try {
      if (existsSync(this.file)) {
        const raw = JSON.parse(readFileSync(this.file, 'utf-8')) as Partial<AppData>
        const d = ConfigStore.defaults()
        // 逐字段合并，保证新增字段有默认值
        this.data = {
          servers: raw.servers ?? d.servers,
          groups: raw.groups ?? d.groups,
          quickCommands: raw.quickCommands ?? d.quickCommands,
          forwards: raw.forwards ?? d.forwards,
          credentials: raw.credentials ?? d.credentials,
          deployProfiles: raw.deployProfiles ?? d.deployProfiles,
          deployGroups: raw.deployGroups ?? d.deployGroups,
          batchHistory: raw.batchHistory ?? d.batchHistory,
          settings: { ...d.settings, ...raw.settings }
        }
        // 一次性迁移：旧版方案 groupId 直接引用服务器分组，复制为独立的部署分组
        const migrated = migrateDeployGroups(this.data.deployProfiles, this.data.deployGroups, this.data.groups)
        if (migrated !== this.data.deployGroups) {
          this.data.deployGroups = migrated
          this.scheduleSave()
        }
        return this.data
      }
    } catch (e) {
      console.error('读取配置失败，使用默认配置', e)
      // 解析失败的文件先改名留档再落默认值，避免随后的保存把原始数据整个覆盖掉（可手工恢复）
      try {
        renameSync(this.file, `${this.file}.corrupt-${Date.now()}`)
      } catch {
        /* 改名失败（被占用等）只能继续用默认值 */
      }
    }
    this.data = ConfigStore.defaults()
    return this.data
  }

  /** 修改配置（回调内直接改对象），返回修改后的数据 */
  mutate(fn: (data: AppData) => void): AppData {
    const data = this.getAll()
    fn(data)
    this.scheduleSave()
    return data
  }

  /** 防抖保存到磁盘（先写临时文件再改名：进程中途被杀不会留下半截的 config.json） */
  private scheduleSave(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer)
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null
      try {
        const dir = join(this.file, '..')
        if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
        const json = JSON.stringify(this.getAll(), null, 2)
        const tmp = `${this.file}.tmp`
        writeFileSync(tmp, json, 'utf-8')
        try {
          renameSync(tmp, this.file)
        } catch {
          writeFileSync(this.file, json, 'utf-8') // 目标被占用导致改名失败时退回直写
        }
      } catch (e) {
        console.error('保存配置失败', e)
      }
    }, 300)
  }
}

export const configStore = new ConfigStore()
