import { app, ipcMain, dialog, shell, BrowserWindow } from 'electron'
import { existsSync, readFileSync } from 'fs'
import { dirname } from 'path'
import { Client } from 'ssh2'
import type {
  AppData,
  ConnectTestRequest,
  ConnectResult,
  CredentialFillRequest,
  CredentialSaveRequest,
  DeployGroup,
  DeployProfile,
  DeployExportRequest,
  DeployImportRequest,
  DeployLastRunRecord,
  ForwardSaveRequest,
  IdRequest,
  ImportSessionsRequest,
  KeypairGenerateRequest,
  MonitorToggleRequest,
  NginxActionRequest,
  NginxBackupListRequest,
  NginxDetectRequest,
  NginxLoadRequest,
  NginxRollbackRequest,
  NginxSaveRequest,
  QuickCommand,
  DeployRunRequest,
  DialogPickerRequest,
  ServerSaveRequest,
  SftpListRequest,
  SftpPathRequest,
  SftpReadFileRequest,
  SftpRenameRequest,
  SftpWriteFileRequest,
  TerminalBroadcastRequest,
  TransferCancelRequest,
  TransferCreateRequest,
  TransferQueueRequest,
  ZmodemActionRequest,
  ZmodemSendRequest,
  DockerActionRequest,
  DockerLogsRequest,
  DockerLogsCloseRequest,
  DockerImageActionRequest,
  DockerPruneRequest,
  DockerVolumeActionRequest,
  DockerNetworkActionRequest,
  DockerInspectRequest,
  DockerEventsToggleRequest,
  OpenExecTerminalRequest,
  LogTailRequest,
  LogSessionRequest,
  BatchRunRequest,
  AiChatRequest,
  AiConfigSaveRequest
} from '@shared/types'
import { configStore } from './store/config-store'
import { deployHistory } from './store/deploy-history'
import { credentialStore } from './store/credential-store'
import { connectionManager } from './services/connection-manager'
import { terminalService } from './services/terminal-service'
import { sftpService } from './services/sftp-service'
import { forwardService } from './services/forward-service'
import { monitorService } from './services/monitor-service'
import { zmodemService } from './services/zmodem-service'
import { importService } from './services/import-service'
import { keypairService } from './services/keypair-service'
import { nginxService } from './services/nginx-service'
import { deployService } from './services/deploy-service'
import { deployIoService } from './services/deploy-io-service'
import { dockerService } from './services/docker-service'
import { logService } from './services/log-service'
import { batchService } from './services/batch-service'
import { aiService } from './services/ai-service'
import { getMainWindow } from './window'

/**
 * IPC 总装：注册全部 handle 通道，把各服务的事件推送接到主窗口。
 * 推送统一走 'app:event' 通道（EventEnvelope 信封）。
 */
export function registerIpc(): void {
  const emit = (topic: string, payload: unknown): void => {
    for (const win of BrowserWindow.getAllWindows()) {
      win.webContents.send('app:event', { topic, payload })
    }
  }

  // 服务事件出口接线
  connectionManager.onStatusChange = (serverId, status, error) => {
    emit('conn:status', { serverId, status, error })
    // 断线时部署流水线同步清场，避免步骤在死连接上无限挂起
    deployService.onConnStatus(serverId, status)
  }
  terminalService.emit = emit
  sftpService.emit = emit
  forwardService.emit = emit
  monitorService.emit = emit
  zmodemService.emit = emit
  zmodemService.getStream = (terminalId) => terminalService.getStream(terminalId)
  deployService.emit = emit
  dockerService.emit = emit
  logService.emit = emit
  batchService.emit = emit
  aiService.emit = emit

  // 连接生命周期 -> 各服务恢复/清理
  connectionManager.registerListeners({
    onConnected(serverId) {
      void terminalService.restoreSessions(serverId)
      void logService.restoreSessions(serverId)
      forwardService.onServerConnected(serverId)
      monitorService.onServerConnected(serverId)
    },
    onDisconnected(serverId) {
      terminalService.exitAllOfServer(serverId, '连接已断开')
      logService.exitAllOfServer(serverId, '连接已断开')
      sftpService.invalidate(serverId)
      forwardService.onServerDisconnected(serverId)
      monitorService.onServerDisconnected(serverId)
      dockerService.onServerDisconnected(serverId)
    }
  })

  // 启动时按已存设置初始化告警开关（之后连接进来的服务器据此决定是否后台采集）
  monitorService.setAlertsEnabled(configStore.getAll().settings.alertEnabled)

  // ============ 配置管理 ============

  ipcMain.handle('config:get', (): AppData => configStore.getAll())

  ipcMain.handle('config:saveServer', (_e, req: ServerSaveRequest): AppData => {
    // 连接参数（地址/账号/认证/私钥/跳板）或密码有变化时，先断开旧连接：
    // 否则已开标签继续连着旧配置，之后自动重连还会悄悄落到新地址上
    const prev = configStore.getAll().servers.find((s) => s.id === req.server.id)
    const credentialChanged = req.plainPassword !== undefined || req.plainPassphrase !== undefined
    const targetChanged =
      !!prev &&
      (prev.host !== req.server.host ||
        prev.port !== req.server.port ||
        prev.username !== req.server.username ||
        prev.authMethod !== req.server.authMethod ||
        (prev.privateKeyPath ?? '') !== (req.server.privateKeyPath ?? '') ||
        (prev.jumpServerId ?? '') !== (req.server.jumpServerId ?? ''))
    if (credentialChanged || targetChanged) connectionManager.disconnect(req.server.id, true)
    return configStore.mutate((data) => {
      const idx = data.servers.findIndex((s) => s.id === req.server.id)
      // 明文密码/口令只在传入时更新密文，未传沿用旧值
      const merged = { ...req.server }
      if (req.plainPassword !== undefined) merged.encryptedPassword = credentialStore.encrypt(req.plainPassword)
      if (req.plainPassphrase !== undefined) merged.encryptedPassphrase = credentialStore.encrypt(req.plainPassphrase)
      if (idx >= 0) data.servers[idx] = merged
      else data.servers.push(merged)
    })
  })

  ipcMain.handle('config:deleteServer', (_e, req: IdRequest): AppData => {
    // 无条件断开（部署/传输等持有者随连接关闭会收到失败）
    connectionManager.disconnect(req.id, true)
    return configStore.mutate((data) => {
      data.servers = data.servers.filter((s) => s.id !== req.id)
      data.forwards = data.forwards.filter((f) => f.serverId !== req.id)
      // 部署方案不再悬挂引用：主服务器置空（运行前校验会拦），步骤目标里剔除该服务器
      for (const p of data.deployProfiles) {
        if (p.serverId === req.id) p.serverId = ''
        for (const s of p.steps) {
          if (s.serverIds) s.serverIds = s.serverIds.filter((x) => x !== req.id)
        }
      }
    })
  })

  ipcMain.handle('config:saveGroup', (_e, group: { id: string; name: string; order: number }): AppData => {
    return configStore.mutate((data) => {
      const idx = data.groups.findIndex((g) => g.id === group.id)
      if (idx >= 0) data.groups[idx] = group
      else data.groups.push(group)
    })
  })

  ipcMain.handle('config:deleteGroup', (_e, req: IdRequest): AppData => {
    return configStore.mutate((data) => {
      data.groups = data.groups.filter((g) => g.id !== req.id)
      for (const s of data.servers) if (s.groupId === req.id) s.groupId = ''
    })
  })

  ipcMain.handle('config:saveQuickCommand', (_e, cmd: QuickCommand): AppData => {
    return configStore.mutate((data) => {
      const idx = data.quickCommands.findIndex((c) => c.id === cmd.id)
      if (idx >= 0) data.quickCommands[idx] = cmd
      else data.quickCommands.push(cmd)
    })
  })

  ipcMain.handle('config:deleteQuickCommand', (_e, req: IdRequest): AppData => {
    return configStore.mutate((data) => {
      data.quickCommands = data.quickCommands.filter((c) => c.id !== req.id)
    })
  })

  ipcMain.handle('config:saveSettings', (_e, settings: AppData['settings']): AppData => {
    const result = configStore.mutate((data) => {
      data.settings = settings
    })
    // 告警开关/阈值变更即时生效（开启时给已连接的服务器补起后台采集，关闭时清掉）
    monitorService.setAlertsEnabled(settings.alertEnabled)
    return result
  })

  /** 测试连接：临时建一条连接（含跳板链），成功即断开，不进连接池 */
  ipcMain.handle('config:testConnection', async (_e, req: ConnectTestRequest): Promise<ConnectResult> => {
    const client = new Client()
    let jumps: Client[] = []
    try {
      const opts: Record<string, unknown> = {
        host: req.host,
        port: req.port,
        username: req.username,
        readyTimeout: 10000
      }
      // 编辑已有服务器且未输入新密码/口令时，回退用已存凭据（渲染层拿不到明文）
      const saved = req.serverId ? configStore.getAll().servers.find((s) => s.id === req.serverId) : undefined
      if (req.authMethod === 'privateKey' && req.privateKeyPath) {
        try {
          opts.privateKey = readFileSync(req.privateKeyPath)
        } catch (e) {
          return { ok: false, error: `读取私钥失败：${String(e)}` }
        }
        const passphrase = req.plainPassphrase ?? (saved?.encryptedPassphrase ? credentialStore.decrypt(saved.encryptedPassphrase) : undefined)
        if (passphrase) opts.passphrase = passphrase
      } else {
        opts.password = req.plainPassword ?? (saved ? credentialStore.decrypt(saved.encryptedPassword) : '')
      }
      // 表单明文凭据组目标参数；跳板链（若有）由连接管理器逐跳打通（host/port 用于跳板向目标打洞）
      jumps = await connectionManager.connectViaChain(
        { jumpServerId: req.jumpServerId, host: req.host, port: req.port },
        opts,
        client
      )
      return { ok: true }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    } finally {
      for (const j of jumps) {
        try {
          j.end()
        } catch {
          /* 忽略 */
        }
      }
      try {
        client.end()
      } catch {
        /* 忽略 */
      }
    }
  })

  // ============ 连接管理 ============

  ipcMain.handle('conn:connect', (_e, req: IdRequest) => connectionManager.connect(req.id))
  ipcMain.handle('conn:disconnect', (_e, req: IdRequest) => connectionManager.disconnect(req.id))

  // ============ 终端 ============

  ipcMain.handle('term:open', (_e, req: Parameters<typeof terminalService.open>[0]) => terminalService.open(req))
  ipcMain.handle('term:write', (_e, req: Parameters<typeof terminalService.write>[0]) => terminalService.write(req))
  ipcMain.handle('term:resize', (_e, req: Parameters<typeof terminalService.resize>[0]) => terminalService.resize(req))
  ipcMain.handle('term:close', (_e, req: IdRequest) => terminalService.close(req.id))

  // ============ SFTP ============

  ipcMain.handle('sftp:list', (_e, req: SftpListRequest) => sftpService.list(req))
  ipcMain.handle('sftp:realpath', (_e, req: SftpPathRequest) => sftpService.realpath(req))
  ipcMain.handle('sftp:mkdir', (_e, req: SftpPathRequest) => sftpService.mkdir(req))
  ipcMain.handle('sftp:delete', (_e, req: SftpPathRequest) => sftpService.delete(req))
  ipcMain.handle('sftp:rename', (_e, req: SftpRenameRequest) => sftpService.rename(req))
  ipcMain.handle('sftp:readFile', (_e, req: SftpReadFileRequest) => sftpService.readFile(req))
  ipcMain.handle('sftp:writeFile', (_e, req: SftpWriteFileRequest) => sftpService.writeFile(req))
  ipcMain.handle('sftp:transfer-create', (_e, req: TransferCreateRequest) => sftpService.createTransfers(req))
  ipcMain.handle('sftp:transfer-cancel', (_e, req: TransferCancelRequest) => sftpService.cancel(req.transferId))
  ipcMain.handle('sftp:transfers', () => sftpService.listTasks())
  ipcMain.handle('sftp:transfers-clear', () => sftpService.clearFinished())
  ipcMain.handle('sftp:queuePaused', (): boolean => sftpService.isPaused())

  // ============ 端口转发 ============

  ipcMain.handle('forward:save', (_e, req: ForwardSaveRequest): AppData => {
    // 只有监听/目标/类型/服务器这些运行时参数变了才停掉旧实例；
    // 改个备注或勾自动启动就把正在跑的隧道停掉，等于无故断线
    const prev = configStore.getAll().forwards.find((f) => f.id === req.rule.id)
    const runtimeKeys: Array<keyof typeof req.rule> = [
      'serverId',
      'forwardType',
      'listenHost',
      'listenPort',
      'targetHost',
      'targetPort'
    ]
    const runtimeChanged = !prev || runtimeKeys.some((k) => prev[k] !== req.rule[k])
    if (runtimeChanged) forwardService.stop(req.rule.id)
    const result = configStore.mutate((data) => {
      const idx = data.forwards.findIndex((f) => f.id === req.rule.id)
      if (idx >= 0) data.forwards[idx] = req.rule
      else data.forwards.push(req.rule)
    })
    // 勾选自动启动且服务器已连接：保存后立即拉起（否则要等下次重连才触发）
    forwardService.onRuleSaved(req.rule)
    return result
  })

  ipcMain.handle('forward:delete', (_e, req: IdRequest): AppData => {
    forwardService.stop(req.id)
    return configStore.mutate((data) => {
      data.forwards = data.forwards.filter((f) => f.id !== req.id)
    })
  })

  ipcMain.handle('forward:start', (_e, req: IdRequest) => forwardService.start(req.id))
  ipcMain.handle('forward:stop', (_e, req: IdRequest) => forwardService.stop(req.id))
  ipcMain.handle('forward:listRuntime', () => forwardService.listRuntime())

  // ============ 监控 ============

  ipcMain.handle('monitor:toggle', (_e, req: MonitorToggleRequest) => monitorService.toggle(req))

  // ============ Zmodem ============

  ipcMain.handle('zmodem:send', (_e, req: ZmodemSendRequest) => zmodemService.sendFiles(req))
  ipcMain.handle('zmodem:action', (_e, req: ZmodemActionRequest) => zmodemService.action(req))

  // ============ 会话导入 / 广播 / 队列 / 密钥 ============

  ipcMain.handle('config:importSessions', (_e, req: ImportSessionsRequest) => importService.importSessions(req))
  ipcMain.handle('term:broadcast', (_e, req: TerminalBroadcastRequest) => terminalService.broadcast(req))
  ipcMain.handle('sftp:queue-paused', (_e, req: TransferQueueRequest) => sftpService.setPaused(req.paused))
  ipcMain.handle('keypair:generate', (_e, req: KeypairGenerateRequest) => keypairService.generate(req))

  // ---- NGINX 可视化 ----
  ipcMain.handle('nginx:detect', (_e, req: NginxDetectRequest) => nginxService.detect(req))
  ipcMain.handle('nginx:load', (_e, req: NginxLoadRequest) => nginxService.load(req))
  ipcMain.handle('nginx:save', (_e, req: NginxSaveRequest) => nginxService.save(req))
  ipcMain.handle('nginx:test', (_e, req: NginxActionRequest) => nginxService.test(req))
  ipcMain.handle('nginx:reload', (_e, req: NginxActionRequest) => nginxService.reload(req))
  ipcMain.handle('nginx:backups', (_e, req: NginxBackupListRequest) => nginxService.backups(req))
  ipcMain.handle('nginx:rollback', (_e, req: NginxRollbackRequest) => nginxService.rollback(req))

  // ---- Docker 可视化 ----
  ipcMain.handle('docker:detect', (_e, req: IdRequest) => dockerService.detect(req.id))
  ipcMain.handle('docker:list', (_e, req: IdRequest) => dockerService.list(req.id))
  ipcMain.handle('docker:action', (_e, req: DockerActionRequest) => dockerService.action(req))
  ipcMain.handle('docker:logs-start', (_e, req: DockerLogsRequest) => dockerService.startLogs(req))
  ipcMain.handle('docker:logs-stop', (_e, req: DockerLogsCloseRequest) => dockerService.stopLogs(req.logKey))
  ipcMain.handle('docker:images', (_e, req: IdRequest) => dockerService.images(req.id))
  ipcMain.handle('docker:image-action', (_e, req: DockerImageActionRequest) => dockerService.imageAction(req))
  ipcMain.handle('docker:prune', (_e, req: DockerPruneRequest) => dockerService.prune(req))
  ipcMain.handle('docker:volumes', (_e, req: IdRequest) => dockerService.volumes(req.id))
  ipcMain.handle('docker:volume-action', (_e, req: DockerVolumeActionRequest) => dockerService.volumeAction(req))
  ipcMain.handle('docker:networks', (_e, req: IdRequest) => dockerService.networks(req.id))
  ipcMain.handle('docker:network-action', (_e, req: DockerNetworkActionRequest) => dockerService.networkAction(req))
  ipcMain.handle('docker:inspect', (_e, req: DockerInspectRequest) => dockerService.inspect(req))
  ipcMain.handle('docker:events-toggle', (_e, req: DockerEventsToggleRequest) => dockerService.toggleEvents(req.serverId, req.enabled))
  ipcMain.handle('term:exec-open', (_e, req: OpenExecTerminalRequest) => terminalService.openExec(req))

  // ---- 快速部署 ----
  ipcMain.handle('config:saveDeployProfile', (_e, profile: DeployProfile): AppData => {
    return configStore.mutate((data) => {
      const idx = data.deployProfiles.findIndex((p) => p.id === profile.id)
      const now = Date.now()
      if (idx >= 0) {
        // 编辑：创建时间/最后部署记录以已存值为准，不被编辑覆盖
        data.deployProfiles[idx] = {
          ...profile,
          updatedAt: now,
          createdAt: data.deployProfiles[idx].createdAt,
          lastRunAt: data.deployProfiles[idx].lastRunAt,
          lastRunResult: data.deployProfiles[idx].lastRunResult
        }
      } else {
        data.deployProfiles.push({ ...profile, updatedAt: now, createdAt: now, lastRunAt: 0 })
      }
    })
  })

  ipcMain.handle('config:deleteDeployProfile', (_e, req: IdRequest): AppData => {
    // 先取消它在进行的部署（否则流水线失去取消入口，继续在服务器上执行）
    deployService.cancelForProfile(req.id)
    const data = configStore.mutate((d) => {
      d.deployProfiles = d.deployProfiles.filter((p) => p.id !== req.id)
    })
    deployHistory.remove(req.id)
    return data
  })

  /** 部署分组保存（upsert；独立于服务器分组） */
  ipcMain.handle('config:saveDeployGroup', (_e, group: DeployGroup): AppData => {
    return configStore.mutate((data) => {
      const idx = data.deployGroups.findIndex((g) => g.id === group.id)
      if (idx >= 0) data.deployGroups[idx] = group
      else data.deployGroups.push(group)
    })
  })

  /** 部署分组删除：组内方案移入未分组（groupId 清空） */
  ipcMain.handle('config:deleteDeployGroup', (_e, req: IdRequest): AppData => {
    return configStore.mutate((data) => {
      data.deployGroups = data.deployGroups.filter((g) => g.id !== req.id)
      for (const p of data.deployProfiles) if (p.groupId === req.id) p.groupId = ''
    })
  })

  ipcMain.handle('deploy:run', (_e, req: DeployRunRequest) => deployService.run(req))
  ipcMain.handle('deploy:cancel', (_e, req: IdRequest) => deployService.cancel(req))
  ipcMain.handle('deploy:getLastRuns', (): Record<string, DeployLastRunRecord> => deployHistory.load())

  /** 部署方案导出：纯配置写 JSON（剔除服务器关联，不含凭据；保存路径由渲染层选好传入） */
  ipcMain.handle('deploy:export', (_e, req: DeployExportRequest) => deployIoService.exportToFile(req))
  /** 部署方案导入：只新增不覆盖（同名自动改名，分组按名称合并；文件路径由渲染层选好传入） */
  ipcMain.handle('deploy:import', (_e, req: DeployImportRequest) => deployIoService.importFromFiles(req))

  // ============ 日志跟踪 ============

  ipcMain.handle('log:start', (_e, req: LogTailRequest) => logService.start(req))
  ipcMain.handle('log:stop', (_e, req: LogSessionRequest) => logService.stop(req))
  ipcMain.handle('log:pause', (_e, req: LogSessionRequest) => logService.pause(req))
  ipcMain.handle('log:resume', (_e, req: LogSessionRequest) => logService.resume(req))

  // ============ 跨服务器批量执行 ============

  ipcMain.handle('batch:run', (_e, req: BatchRunRequest) => batchService.run(req))
  ipcMain.handle('batch:cancel', (_e, req: IdRequest) => batchService.cancel(req.id))

  // ============ AI 运维助手 ============

  ipcMain.handle('ai:chat', (_e, req: AiChatRequest) => aiService.chat(req))
  ipcMain.handle('ai:saveConfig', (_e, req: AiConfigSaveRequest) => aiService.saveConfig(req))
  ipcMain.handle('ai:status', () => aiService.status())

  // ============ 密码库（快捷填充） ============

  ipcMain.handle('credential:save', (_e, req: CredentialSaveRequest): AppData => {
    return configStore.mutate((d) => {
      const encrypted = credentialStore.encrypt(req.plainPassword)
      const idx = d.credentials.findIndex((c) => c.id === req.item.id)
      if (idx >= 0) {
        // 编辑：未传新密码时沿用旧密文
        const old = d.credentials[idx]
        d.credentials[idx] = {
          ...req.item,
          id: old.id,
          encryptedPassword: req.plainPassword ? encrypted : old.encryptedPassword,
          createdAt: old.createdAt
        }
      } else {
        d.credentials.push({
          id: req.item.id || `c-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          name: req.item.name,
          remark: req.item.remark,
          encryptedPassword: encrypted,
          createdAt: Date.now()
        })
      }
    })
  })

  ipcMain.handle('credential:delete', (_e, req: IdRequest): AppData => {
    return configStore.mutate((d) => {
      d.credentials = d.credentials.filter((c) => c.id !== req.id)
    })
  })

  /** 解密后直接写入目标终端（明文不回渲染层），返回是否成功 */
  ipcMain.handle('credential:fill', (_e, req: CredentialFillRequest): { ok: boolean; error?: string } => {
    const item = configStore.getAll().credentials.find((c) => c.id === req.credentialId)
    if (!item) return { ok: false, error: '密码条目不存在' }
    const plain = credentialStore.decrypt(item.encryptedPassword)
    if (!plain) return { ok: false, error: '密码解密失败' }
    terminalService.write({ terminalId: req.terminalId, data: plain + '\r' })
    return { ok: true }
  })

  // ---- 窗口 ----
  /** 主题切换时更新自定义标题栏颜色 */
  ipcMain.handle('window:set-titlebar', (_e, req: { color: string; symbolColor: string }) => {
    // 只作用于主窗口（带 titleBarOverlay）；闪屏等辅助窗口没有 overlay 配置，调用会抛错
    const win = getMainWindow()
    if (!win) return
    try {
      win.setTitleBarOverlay(req as never)
    } catch (e) {
      console.warn('setTitleBarOverlay 失败', e instanceof Error ? e.message : e)
    }
  })

  // ============ 系统对话框 ============

  /** 应用版本（状态栏展示；打包后取 package.json 的 version） */
  ipcMain.handle('app:version', (): string => app.getVersion())

  /** 选择器起始定位路径：路径不存在时退到其父目录（父目录也没有则交还系统默认位置） */
  const resolveDefaultPath = (p?: string): string | undefined => {
    if (!p) return undefined
    if (existsSync(p)) return p
    const dir = dirname(p)
    return existsSync(dir) ? dir : undefined
  }

  ipcMain.handle(
    'dialog:openFile',
    async (_e, req: DialogPickerRequest): Promise<string[]> => {
      const r = await dialog.showOpenDialog({
        title: req.title,
        defaultPath: resolveDefaultPath(req.defaultPath),
        filters: req.filters,
        properties: ['openFile', ...(req.multiple ? (['multiSelections'] as const) : [])]
      })
      return r.canceled ? [] : r.filePaths
    }
  )

  /** 通用保存对话框：返回保存路径，取消返回空串 */
  ipcMain.handle('dialog:saveFile', async (_e, req: DialogPickerRequest): Promise<string> => {
    const r = await dialog.showSaveDialog({
      title: req.title,
      defaultPath: resolveDefaultPath(req.defaultPath),
      filters: req.filters
    })
    return r.canceled || !r.filePath ? '' : r.filePath
  })

  ipcMain.handle('dialog:openDirectory', async (_e, req: { title?: string; defaultPath?: string }): Promise<string> => {
    const r = await dialog.showOpenDialog({
      title: req.title,
      defaultPath: resolveDefaultPath(req.defaultPath),
      properties: ['openDirectory', 'createDirectory']
    })
    return r.canceled ? '' : r.filePaths[0]
  })

  ipcMain.handle('shell:showInFolder', (_e, req: { path: string }) => shell.showItemInFolder(req.path))
}
