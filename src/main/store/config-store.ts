import { app } from 'electron'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { join } from 'path'
import type { AppData, AppSettings } from '@shared/types'
import { migrateDeployGroups } from '@shared/deploy-utils'

/**
 * 应用配置持久化：userData/config.json
 * 写入做了 300ms 防抖，避免频繁改动时反复落盘；退出时由 flush() 同步落盘。
 */
class ConfigStore {
  private data: AppData | null = null
  private saveTimer: NodeJS.Timeout | null = null
  private readonly file: string

  constructor() {
    // E2E 自测模式（YST_E2E=1）使用独立配置文件：
    // 自测脚本会整体覆盖 servers/forwards，与真实配置共用文件会毁掉用户数据（已发生过事故）
    this.file = join(app.getPath('userData'), process.env.YST_E2E === '1' ? 'config.e2e.json' : 'config.json')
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

  /** 取数组字段：类型不对（手工改坏等）时回退空数组，避免后续 find/filter 崩溃 */
  private static arrayField<T>(v: unknown, fallback: T[]): T[] {
    return Array.isArray(v) ? (v as T[]) : fallback
  }

  /** 按默认结构归一化原始配置：补默认值并校验数组字段类型 */
  private static normalize(raw: Partial<AppData>): AppData {
    const d = ConfigStore.defaults()
    return {
      servers: ConfigStore.arrayField(raw.servers, d.servers),
      groups: ConfigStore.arrayField(raw.groups, d.groups),
      quickCommands: ConfigStore.arrayField(raw.quickCommands, d.quickCommands),
      forwards: ConfigStore.arrayField(raw.forwards, d.forwards),
      credentials: ConfigStore.arrayField(raw.credentials, d.credentials),
      deployProfiles: ConfigStore.arrayField(raw.deployProfiles, d.deployProfiles),
      deployGroups: ConfigStore.arrayField(raw.deployGroups, d.deployGroups),
      batchHistory: ConfigStore.arrayField(raw.batchHistory, d.batchHistory),
      settings: { ...d.settings, ...(raw.settings && typeof raw.settings === 'object' ? raw.settings : {}) }
    }
  }

  /** 读取全部配置（懒加载，进程内缓存） */
  getAll(): AppData {
    if (this.data) return this.data
    if (existsSync(this.file)) {
      try {
        // 去掉 UTF-8 BOM（Windows 记事本保存会带），避免被误判为损坏配置
        const text = readFileSync(this.file, 'utf-8').replace(/^\uFEFF/, '')
        const raw = JSON.parse(text) as Partial<AppData>
        const data = ConfigStore.normalize(raw)
        // 一次性迁移：旧版方案 groupId 直接引用服务器分组，复制为独立的部署分组
        const migrated = migrateDeployGroups(data.deployProfiles, data.deployGroups, data.groups)
        if (migrated !== data.deployGroups) {
          data.deployGroups = migrated
          this.data = data
          this.scheduleSave()
          return data
        }
        this.data = data
        return data
      } catch (e) {
        if (e instanceof SyntaxError) {
          console.error('配置文件解析失败，已备份为 .corrupt-* 并使用默认配置', e)
          // 仅 JSON 语法损坏才改名留档；权限/占用等 IO 错误保留原文件，避免破坏可恢复数据
          try {
            renameSync(this.file, `${this.file}.corrupt-${Date.now()}`)
          } catch {
            /* 改名失败（被占用等）只能继续用默认值 */
          }
        } else {
          console.error('读取配置失败（保留原文件，使用默认配置）', e)
        }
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

  /** 防抖保存到磁盘 */
  private scheduleSave(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer)
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null
      this.writeNow()
    }, 300)
  }

  /** 立即同步落盘（退出前调用，避免 300ms 防抖窗口内丢失最后一次修改） */
  flush(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer)
      this.saveTimer = null
    }
    if (this.data) this.writeNow()
  }

  /** 原子写入：先写临时文件再改名；改名失败保留原文件与临时文件，下次再试 */
  private writeNow(): void {
    try {
      const dir = join(this.file, '..')
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
      const json = JSON.stringify(this.data ?? this.getAll(), null, 2)
      const tmp = `${this.file}.tmp`
      writeFileSync(tmp, json, 'utf-8')
      try {
        renameSync(tmp, this.file)
      } catch (e) {
        console.error('配置落盘失败（原文件已保留，临时文件将在下次保存时覆盖）', e)
      }
    } catch (e) {
      console.error('保存配置失败', e)
    }
  }
}

export const configStore = new ConfigStore()
