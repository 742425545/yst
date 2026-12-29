import type {
  AppData,
  ConnectResult,
  ConnectTestRequest,
  CredentialFillRequest,
  CredentialSaveRequest,
  DeployGroup,
  DeployProfile,
  DeployExportRequest,
  DeployExportResult,
  DeployImportRequest,
  DeployImportResult,
  DeployLastRunRecord,
  DeployRunEvent,
  DeployRunRequest,
  DeployRunResult,
  NginxActionRequest,
  NginxActionResult,
  NginxBackupItem,
  NginxBackupListRequest,
  NginxConfFile,
  NginxDetectRequest,
  NginxDetectResult,
  NginxLoadRequest,
  NginxRollbackRequest,
  NginxSaveRequest,
  NginxSaveResult,
  ConnStatusEvent,
  EventEnvelope,
  FileEntry,
  ForwardRuntime,
  ForwardSaveRequest,
  ForwardRule,
  IdRequest,
  ImportSessionsRequest,
  ImportSessionsResult,
  KeypairGenerateRequest,
  KeypairGenerateResult,
  MonitorSnapshot,
  MonitorToggleRequest,
  ServerSaveRequest,
  SftpListRequest,
  SftpPathRequest,
  SftpReadFileRequest,
  SftpReadFileResult,
  SftpRenameRequest,
  SftpWriteFileRequest,
  SftpWriteFileResult,
  TerminalBroadcastRequest,
  TerminalDataEvent,
  TerminalExitEvent,
  TerminalInput,
  TerminalResize,
  TransferCancelRequest,
  TransferCreateRequest,
  TransferQueueRequest,
  TransferTask,
  ZmodemActionRequest,
  ZmodemEndEvent,
  ZmodemProgressEvent,
  ZmodemSendRequest,
  ZmodemStart,
  OpenTerminalRequest,
  DockerDetectResult,
  DockerContainer,
  DockerActionRequest,
  DockerActionResult,
  DockerLogsRequest,
  DockerLogsCloseRequest,
  OpenExecTerminalRequest,
  DockerLogsEvent,
  DockerLogsEndEvent,
  DockerImage,
  DockerImageActionRequest,
  DockerPruneRequest,
  DockerPruneResult,
  DockerVolume,
  DockerVolumeActionRequest,
  DockerNetworkInfo,
  DockerNetworkActionRequest,
  DockerContainerDetail,
  DockerInspectRequest,
  DockerEventsToggleRequest,
  LogTailRequest,
  LogSessionRequest,
  LogDataEvent,
  LogExitEvent,
  BatchRunRequest,
  BatchProgressEvent,
  AiChatRequest,
  AiChatResultEvent,
  AiConfigSaveRequest,
  AiStatus,
  QuickCommand
} from '@shared/types'

/**
 * window.api 的类型定义（与 preload/index.ts 暴露的方法一一对应）
 */
declare global {
  interface Window {
    api: {
      // ---- 配置 ----
      getConfig(): Promise<AppData>
      saveServer(req: ServerSaveRequest): Promise<AppData>
      deleteServer(req: IdRequest): Promise<AppData>
      saveGroup(req: { id: string; name: string; order: number }): Promise<AppData>
      deleteGroup(req: IdRequest): Promise<AppData>
      saveQuickCommand(req: QuickCommand): Promise<AppData>
      deleteQuickCommand(req: IdRequest): Promise<AppData>
      saveSettings(req: AppData['settings']): Promise<AppData>
      testConnection(req: ConnectTestRequest): Promise<ConnectResult>

      // ---- 连接 ----
      connect(req: IdRequest): Promise<void>
      disconnect(req: IdRequest): Promise<void>

      // ---- 终端 ----
      termOpen(req: OpenTerminalRequest): Promise<void>
      termWrite(req: TerminalInput): Promise<void>
      termResize(req: TerminalResize): Promise<void>
      termClose(req: IdRequest): Promise<void>

      // ---- SFTP ----
      sftpList(req: SftpListRequest): Promise<FileEntry[]>
      sftpRealpath(req: SftpPathRequest): Promise<string>
      sftpMkdir(req: SftpPathRequest): Promise<void>
      sftpDelete(req: SftpPathRequest): Promise<void>
      sftpRename(req: SftpRenameRequest): Promise<void>
      /** 在线编辑：读远端文本文件全文 */
      sftpReadFile(req: SftpReadFileRequest): Promise<SftpReadFileResult>
      /** 在线编辑：写回（mtime 冲突检测，conflict 时由用户决定是否强制覆盖） */
      sftpWriteFile(req: SftpWriteFileRequest): Promise<SftpWriteFileResult>
      transferCreate(req: TransferCreateRequest): Promise<void>
      transferCancel(req: TransferCancelRequest): Promise<void>
      transfers(): Promise<TransferTask[]>
      transfersClear(): Promise<void>
      /** 队列当前是否暂停（面板打开时同步按钮状态） */
      transferQueuePausedGet(): Promise<boolean>

      // ---- 端口转发 ----
      forwardSave(req: ForwardSaveRequest): Promise<AppData>
      forwardDelete(req: IdRequest): Promise<AppData>
      forwardStart(req: IdRequest): Promise<void>
      forwardStop(req: IdRequest): Promise<void>
      forwardListRuntime(): Promise<ForwardRuntime[]>

      // ---- 监控 ----
      monitorToggle(req: MonitorToggleRequest): Promise<void>

      // ---- Zmodem ----
      zmodemSend(req: ZmodemSendRequest): Promise<void>
      zmodemAction(req: ZmodemActionRequest): Promise<void>

      // ---- 会话导入 / 广播 / 队列 / 密钥 ----
      importSessions(req: ImportSessionsRequest): Promise<ImportSessionsResult>
      termBroadcast(req: TerminalBroadcastRequest): Promise<number>
      transferQueuePaused(req: TransferQueueRequest): Promise<void>
      generateKeypair(req: KeypairGenerateRequest): Promise<KeypairGenerateResult>

      // ---- 密码库 ----
      credentialSave(req: CredentialSaveRequest): Promise<AppData>
      credentialDelete(req: IdRequest): Promise<AppData>
      credentialFill(req: CredentialFillRequest): Promise<{ ok: boolean; error?: string }>

      // ---- NGINX 可视化 ----
      nginxDetect(req: NginxDetectRequest): Promise<NginxDetectResult>
      nginxLoad(req: NginxLoadRequest): Promise<NginxConfFile[]>
      nginxSave(req: NginxSaveRequest): Promise<NginxSaveResult>
      nginxTest(req: NginxActionRequest): Promise<NginxActionResult>
      nginxReload(req: NginxActionRequest): Promise<NginxActionResult>
      nginxBackups(req: NginxBackupListRequest): Promise<NginxBackupItem[]>
      nginxRollback(req: NginxRollbackRequest): Promise<{ ok: boolean; error?: string }>

      // ---- Docker 可视化 ----
      dockerDetect(req: IdRequest): Promise<DockerDetectResult>
      dockerList(req: IdRequest): Promise<DockerContainer[]>
      dockerAction(req: DockerActionRequest): Promise<DockerActionResult>
      dockerLogsStart(req: DockerLogsRequest): Promise<void>
      dockerLogsStop(req: DockerLogsCloseRequest): Promise<void>
      dockerImages(req: IdRequest): Promise<DockerImage[]>
      dockerImageAction(req: DockerImageActionRequest): Promise<DockerActionResult>
      dockerPrune(req: DockerPruneRequest): Promise<DockerPruneResult>
      dockerVolumes(req: IdRequest): Promise<DockerVolume[]>
      dockerVolumeAction(req: DockerVolumeActionRequest): Promise<DockerActionResult>
      dockerNetworks(req: IdRequest): Promise<DockerNetworkInfo[]>
      dockerNetworkAction(req: DockerNetworkActionRequest): Promise<DockerActionResult>
      dockerInspect(req: DockerInspectRequest): Promise<DockerContainerDetail>
      dockerEventsToggle(req: DockerEventsToggleRequest): Promise<void>
      /** exec 终端（通用：容器终端等） */
      termExecOpen(req: OpenExecTerminalRequest): Promise<void>

      // ---- 日志跟踪 ----
      logStart(req: LogTailRequest): Promise<void>
      logStop(req: LogSessionRequest): Promise<void>
      logPause(req: LogSessionRequest): Promise<void>
      logResume(req: LogSessionRequest): Promise<void>

      // ---- 跨服务器批量执行 ----
      batchRun(req: BatchRunRequest): Promise<void>
      batchCancel(req: IdRequest): Promise<void>

      // ---- AI 运维助手 ----
      aiChat(req: AiChatRequest): Promise<void>
      aiSaveConfig(req: AiConfigSaveRequest): Promise<AiStatus>
      aiStatus(): Promise<AiStatus>

      // ---- 快速部署 ----
      saveDeployProfile(profile: DeployProfile): Promise<AppData>
      deleteDeployProfile(req: IdRequest): Promise<AppData>
      saveDeployGroup(group: DeployGroup): Promise<AppData>
      deleteDeployGroup(req: IdRequest): Promise<AppData>
      deployRun(req: DeployRunRequest): Promise<DeployRunResult>
      deployCancel(req: IdRequest): Promise<{ ok: boolean; error?: string }>
      getLastDeployRuns(): Promise<Record<string, DeployLastRunRecord>>
      deployExport(req: DeployExportRequest): Promise<DeployExportResult>
      deployImport(req: DeployImportRequest): Promise<DeployImportResult>

      // ---- 窗口 ----
      setTitleBarColors(req: { color: string; symbolColor: string }): Promise<void>

      // ---- 系统对话框 ----
      /** 应用版本（状态栏展示） */
      getAppVersion(): Promise<string>
      openFilePicker(req: { title?: string; multiple?: boolean; defaultPath?: string; filters?: { name: string; extensions: string[] }[] }): Promise<string[]>
      openDirPicker(req: { title?: string; defaultPath?: string }): Promise<string>
      saveFilePicker(req: { title?: string; defaultPath?: string; filters?: { name: string; extensions: string[] }[] }): Promise<string>
      showInFolder(req: { path: string }): Promise<void>
      openExternal(req: { url: string }): Promise<boolean>
      /** 拖拽的 File 对象 -> 本地绝对路径 */
      getFilePath(file: File): string

      // ---- 事件订阅 ----
      onEvent(cb: (env: EventEnvelope) => void): () => void
    }
  }
}

// 事件 payload 的类型映射（onEvent 回调里用）
export interface EventPayloadMap {
  'terminal:data': TerminalDataEvent
  'terminal:exit': TerminalExitEvent
  'conn:status': ConnStatusEvent
  'sftp:progress': TransferTask
  'forward:runtime': ForwardRuntime
  'monitor:snapshot': MonitorSnapshot
  'zmodem:start': ZmodemStart
  'zmodem:progress': ZmodemProgressEvent
  'zmodem:end': ZmodemEndEvent
  'deploy:progress': DeployRunEvent
  'docker:logs': DockerLogsEvent
  'docker:logs-end': DockerLogsEndEvent
  'docker:pull': { key: string; line: string }
  'docker:pull-end': { key: string; ok: boolean; error?: string }
  'logs:data': LogDataEvent
  'logs:exit': LogExitEvent
  'batch:progress': BatchProgressEvent
  'ai:result': AiChatResultEvent
}

export {}
