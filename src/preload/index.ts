import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { EventEnvelope } from '@shared/types'

/**
 * 渲染进程可用的桥接 API（window.api）。
 * 全部走 ipcRenderer.invoke / 单一 'app:event' 事件通道。
 */
contextBridge.exposeInMainWorld('api', {
  // ---- 配置 ----
  getConfig: (): Promise<unknown> => ipcRenderer.invoke('config:get'),
  saveServer: (req: unknown): Promise<unknown> => ipcRenderer.invoke('config:saveServer', req),
  deleteServer: (req: unknown): Promise<unknown> => ipcRenderer.invoke('config:deleteServer', req),
  saveGroup: (req: unknown): Promise<unknown> => ipcRenderer.invoke('config:saveGroup', req),
  deleteGroup: (req: unknown): Promise<unknown> => ipcRenderer.invoke('config:deleteGroup', req),
  saveQuickCommand: (req: unknown): Promise<unknown> => ipcRenderer.invoke('config:saveQuickCommand', req),
  deleteQuickCommand: (req: unknown): Promise<unknown> => ipcRenderer.invoke('config:deleteQuickCommand', req),
  saveSettings: (req: unknown): Promise<unknown> => ipcRenderer.invoke('config:saveSettings', req),
  testConnection: (req: unknown): Promise<unknown> => ipcRenderer.invoke('config:testConnection', req),

  // ---- 连接 ----
  connect: (req: unknown): Promise<void> => ipcRenderer.invoke('conn:connect', req),
  disconnect: (req: unknown): Promise<void> => ipcRenderer.invoke('conn:disconnect', req),

  // ---- 终端 ----
  termOpen: (req: unknown): Promise<void> => ipcRenderer.invoke('term:open', req),
  termWrite: (req: unknown): Promise<void> => ipcRenderer.invoke('term:write', req),
  termResize: (req: unknown): Promise<void> => ipcRenderer.invoke('term:resize', req),
  termClose: (req: unknown): Promise<void> => ipcRenderer.invoke('term:close', req),

  // ---- SFTP ----
  sftpList: (req: unknown): Promise<unknown> => ipcRenderer.invoke('sftp:list', req),
  sftpRealpath: (req: unknown): Promise<unknown> => ipcRenderer.invoke('sftp:realpath', req),
  sftpMkdir: (req: unknown): Promise<void> => ipcRenderer.invoke('sftp:mkdir', req),
  sftpDelete: (req: unknown): Promise<void> => ipcRenderer.invoke('sftp:delete', req),
  sftpRename: (req: unknown): Promise<void> => ipcRenderer.invoke('sftp:rename', req),
  sftpReadFile: (req: unknown): Promise<unknown> => ipcRenderer.invoke('sftp:readFile', req),
  sftpWriteFile: (req: unknown): Promise<unknown> => ipcRenderer.invoke('sftp:writeFile', req),
  transferCreate: (req: unknown): Promise<void> => ipcRenderer.invoke('sftp:transfer-create', req),
  transferCancel: (req: unknown): Promise<void> => ipcRenderer.invoke('sftp:transfer-cancel', req),
  transfers: (): Promise<unknown> => ipcRenderer.invoke('sftp:transfers'),
  transfersClear: (): Promise<void> => ipcRenderer.invoke('sftp:transfers-clear'),
  transferQueuePausedGet: (): Promise<boolean> => ipcRenderer.invoke('sftp:queuePaused'),

  // ---- 端口转发 ----
  forwardSave: (req: unknown): Promise<unknown> => ipcRenderer.invoke('forward:save', req),
  forwardDelete: (req: unknown): Promise<unknown> => ipcRenderer.invoke('forward:delete', req),
  forwardStart: (req: unknown): Promise<void> => ipcRenderer.invoke('forward:start', req),
  forwardStop: (req: unknown): Promise<void> => ipcRenderer.invoke('forward:stop', req),
  forwardListRuntime: (): Promise<unknown> => ipcRenderer.invoke('forward:listRuntime'),

  // ---- 监控 ----
  monitorToggle: (req: unknown): Promise<void> => ipcRenderer.invoke('monitor:toggle', req),

  // ---- Zmodem ----
  zmodemSend: (req: unknown): Promise<void> => ipcRenderer.invoke('zmodem:send', req),
  zmodemAction: (req: unknown): Promise<void> => ipcRenderer.invoke('zmodem:action', req),

  // ---- 会话导入 / 广播 / 队列 / 密钥 ----
  importSessions: (req: unknown): Promise<unknown> => ipcRenderer.invoke('config:importSessions', req),
  termBroadcast: (req: unknown): Promise<number> => ipcRenderer.invoke('term:broadcast', req),
  transferQueuePaused: (req: unknown): Promise<void> => ipcRenderer.invoke('sftp:queue-paused', req),
  generateKeypair: (req: unknown): Promise<unknown> => ipcRenderer.invoke('keypair:generate', req),

  // ---- 密码库 ----
  credentialSave: (req: unknown): Promise<unknown> => ipcRenderer.invoke('credential:save', req),
  credentialDelete: (req: unknown): Promise<unknown> => ipcRenderer.invoke('credential:delete', req),
  credentialFill: (req: unknown): Promise<unknown> => ipcRenderer.invoke('credential:fill', req),

  // ---- NGINX 可视化 ----
  nginxDetect: (req: unknown): Promise<unknown> => ipcRenderer.invoke('nginx:detect', req),
  nginxLoad: (req: unknown): Promise<unknown> => ipcRenderer.invoke('nginx:load', req),
  nginxSave: (req: unknown): Promise<unknown> => ipcRenderer.invoke('nginx:save', req),
  nginxTest: (req: unknown): Promise<unknown> => ipcRenderer.invoke('nginx:test', req),
  nginxReload: (req: unknown): Promise<unknown> => ipcRenderer.invoke('nginx:reload', req),
  nginxBackups: (req: unknown): Promise<unknown> => ipcRenderer.invoke('nginx:backups', req),
  nginxRollback: (req: unknown): Promise<unknown> => ipcRenderer.invoke('nginx:rollback', req),

  // ---- Docker 可视化 ----
  dockerDetect: (req: unknown): Promise<unknown> => ipcRenderer.invoke('docker:detect', req),
  dockerList: (req: unknown): Promise<unknown> => ipcRenderer.invoke('docker:list', req),
  dockerAction: (req: unknown): Promise<unknown> => ipcRenderer.invoke('docker:action', req),
  dockerLogsStart: (req: unknown): Promise<void> => ipcRenderer.invoke('docker:logs-start', req),
  dockerLogsStop: (req: unknown): Promise<void> => ipcRenderer.invoke('docker:logs-stop', req),
  dockerImages: (req: unknown): Promise<unknown> => ipcRenderer.invoke('docker:images', req),
  dockerImageAction: (req: unknown): Promise<unknown> => ipcRenderer.invoke('docker:image-action', req),
  dockerPrune: (req: unknown): Promise<unknown> => ipcRenderer.invoke('docker:prune', req),
  dockerVolumes: (req: unknown): Promise<unknown> => ipcRenderer.invoke('docker:volumes', req),
  dockerVolumeAction: (req: unknown): Promise<unknown> => ipcRenderer.invoke('docker:volume-action', req),
  dockerNetworks: (req: unknown): Promise<unknown> => ipcRenderer.invoke('docker:networks', req),
  dockerNetworkAction: (req: unknown): Promise<unknown> => ipcRenderer.invoke('docker:network-action', req),
  dockerInspect: (req: unknown): Promise<unknown> => ipcRenderer.invoke('docker:inspect', req),
  dockerEventsToggle: (req: unknown): Promise<void> => ipcRenderer.invoke('docker:events-toggle', req),

  // ---- exec 终端（通用：容器终端等） ----
  termExecOpen: (req: unknown): Promise<void> => ipcRenderer.invoke('term:exec-open', req),

  // ---- 日志跟踪（tail -F 可视化） ----
  logStart: (req: unknown): Promise<void> => ipcRenderer.invoke('log:start', req),
  logStop: (req: unknown): Promise<void> => ipcRenderer.invoke('log:stop', req),
  logPause: (req: unknown): Promise<void> => ipcRenderer.invoke('log:pause', req),
  logResume: (req: unknown): Promise<void> => ipcRenderer.invoke('log:resume', req),

  // ---- 跨服务器批量执行 ----
  batchRun: (req: unknown): Promise<void> => ipcRenderer.invoke('batch:run', req),
  batchCancel: (req: unknown): Promise<void> => ipcRenderer.invoke('batch:cancel', req),

  // ---- AI 运维助手 ----
  aiChat: (req: unknown): Promise<void> => ipcRenderer.invoke('ai:chat', req),
  aiSaveConfig: (req: unknown): Promise<unknown> => ipcRenderer.invoke('ai:saveConfig', req),
  aiStatus: (): Promise<unknown> => ipcRenderer.invoke('ai:status'),

  // ---- 快速部署 ----
  saveDeployProfile: (req: unknown): Promise<unknown> => ipcRenderer.invoke('config:saveDeployProfile', req),
  deleteDeployProfile: (req: unknown): Promise<unknown> => ipcRenderer.invoke('config:deleteDeployProfile', req),
  saveDeployGroup: (req: unknown): Promise<unknown> => ipcRenderer.invoke('config:saveDeployGroup', req),
  deleteDeployGroup: (req: unknown): Promise<unknown> => ipcRenderer.invoke('config:deleteDeployGroup', req),
  deployRun: (req: unknown): Promise<unknown> => ipcRenderer.invoke('deploy:run', req),
  deployCancel: (req: unknown): Promise<unknown> => ipcRenderer.invoke('deploy:cancel', req),
  getLastDeployRuns: (): Promise<unknown> => ipcRenderer.invoke('deploy:getLastRuns'),
  deployExport: (req: unknown): Promise<unknown> => ipcRenderer.invoke('deploy:export', req),
  deployImport: (req: unknown): Promise<unknown> => ipcRenderer.invoke('deploy:import', req),

  // ---- 窗口 ----
  setTitleBarColors: (req: unknown): Promise<void> => ipcRenderer.invoke('window:set-titlebar', req),

  // ---- 系统对话框 ----
  /** 应用版本（状态栏展示） */
  getAppVersion: (): Promise<string> => ipcRenderer.invoke('app:version'),
  openFilePicker: (req: unknown): Promise<unknown> => ipcRenderer.invoke('dialog:openFile', req),
  openDirPicker: (req: unknown): Promise<unknown> => ipcRenderer.invoke('dialog:openDirectory', req),
  saveFilePicker: (req: unknown): Promise<unknown> => ipcRenderer.invoke('dialog:saveFile', req),
  showInFolder: (req: unknown): Promise<void> => ipcRenderer.invoke('shell:showInFolder', req),
  /** 受控打开外部链接（只允许 http/https） */
  openExternal: (req: unknown): Promise<boolean> => ipcRenderer.invoke('shell:openExternal', req),
  /** 拖拽进窗口的 File 对象取本地绝对路径（Electron 32+ 需走 webUtils） */
  getFilePath: (file: File): string => webUtils.getPathForFile(file),

  // ---- 事件订阅（返回取消订阅函数）----
  onEvent: (cb: (env: EventEnvelope) => void): (() => void) => {
    const listener = (_e: unknown, env: EventEnvelope): void => cb(env)
    ipcRenderer.on('app:event', listener as never)
    return () => ipcRenderer.removeListener('app:event', listener as never)
  }
})
