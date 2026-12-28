/**
 * 主进程 / 渲染进程共享的类型定义（IPC 契约）
 * 约定：所有 IPC 出入参超过 2 个参数的接口一律使用本文件中的实体对象，禁止裸 Map。
 */

// ============ 服务器与配置管理 ============

/** 认证方式：password=密码登录，privateKey=私钥文件登录 */
export type AuthMethod = 'password' | 'privateKey'

/** 服务器连接配置（持久化单元，密码等敏感字段仅存密文） */
export interface ServerConfig {
  /** 唯一 ID（uuid） */
  id: string
  /** 显示名称 */
  name: string
  /** 主机地址（IP 或域名） */
  host: string
  /** SSH 端口，默认 22 */
  port: number
  /** 登录用户名 */
  username: string
  /** 认证方式 */
  authMethod: AuthMethod
  /** 密码密文（safeStorage/DPAPI 加密后 base64），password 方式时使用 */
  encryptedPassword?: string
  /** 私钥文件绝对路径，privateKey 方式时使用 */
  privateKeyPath?: string
  /** 私钥口令密文，privateKey 方式且密钥有口令时使用 */
  encryptedPassphrase?: string
  /** 跳板机服务器 ID（经由该服务器中转连接目标，等价 ssh -J；空/未定义=直连） */
  jumpServerId?: string
  /** 所属分组 ID，空串表示未分组 */
  groupId: string
  /** 备注 */
  remark?: string
  /** 是否收藏（侧栏顶部"收藏"区置顶展示） */
  favorite?: boolean
  /** 颜色标记（预设色值，如 #18a058；未设置时为空） */
  color?: string
  /** 创建时间（毫秒时间戳） */
  createdAt: number
  /** 最后连接时间（毫秒时间戳），0 表示从未连接 */
  lastConnectedAt: number
}

/** 服务器分组 */
export interface ServerGroup {
  /** 唯一 ID */
  id: string
  /** 分组名 */
  name: string
  /** 排序序号（小的在前） */
  order: number
}

/** 快速命令（终端标签页下方的快捷按钮） */
export interface QuickCommand {
  /** 唯一 ID */
  id: string
  /** 按钮显示名 */
  name: string
  /** 命令内容，发送时自动补换行 */
  command: string
  /** 多步序列（可选）：非空时忽略 command，逐条顺序发送；命令里的 {占位符} 点击时弹窗填值 */
  steps?: string[]
}

/** 终端配色主题名 */
export type TerminalThemeName = 'dark' | 'solarized-dark' | 'dracula' | 'nord' | 'one-dark'

/** 界面主题：dark=深色 light=浅色 auto=跟随系统 */
export type UiTheme = 'dark' | 'light' | 'auto'

/** 密码库条目（快捷填充用，密码以 DPAPI 密文存储） */
export interface CredentialItem {
  /** 唯一 ID */
  id: string
  /** 显示名（如：生产-DB） */
  name: string
  /** 密码密文（safeStorage/DPAPI 加密后 base64） */
  encryptedPassword: string
  /** 备注 */
  remark?: string
  /** 创建时间（毫秒时间戳） */
  createdAt: number
}

/** 密码库保存请求 */
export interface CredentialSaveRequest {
  /** 条目（id 为空表示新建；密文由主进程生成） */
  item: { id: string; name: string; remark?: string }
  /** 明文密码（保存时传输，加密后落盘） */
  plainPassword: string
}

/** 密码填充到终端请求（主进程解密后直接写入，明文不回渲染层） */
export interface CredentialFillRequest {
  /** 密码库条目 ID */
  credentialId: string
  /** 目标终端会话 ID */
  terminalId: string
}

// ============ NGINX 可视化配置 ============

/** nginx 部署方式：host=主机部署 docker=Docker 容器（挂载式，容器名手动填写） */
export type NginxDeployMode = 'host' | 'docker'

/** nginx 环境检测请求 */
export interface NginxDetectRequest {
  /** 服务器配置 ID */
  serverId: string
  /** 部署方式（自动检测已不再依赖它；保留字段用于"只查接定方式"的旧调用） */
  mode: NginxDeployMode
  /** 手动指定容器名（自动检测补漏，可选） */
  containerName?: string
}

/** nginx 环境检测结果 */
/** 一个可用的 nginx 实例（宿主机直装 / Docker 容器） */
export interface NginxInstance {
  /** 实例标识：host 或 docker:<容器名> */
  key: string
  /** 部署方式 */
  mode: NginxDeployMode
  /** Docker 容器名（mode=docker 时有值） */
  containerName?: string
  /** 容器镜像（mode=docker 时有值，便于辨认） */
  image?: string
  /** nginx 版本 */
  version: string
  /** 可编辑的配置目录（conf.d）；容器未把配置目录挂载到宿主机时为空 */
  confDir?: string
  /** 不可用的原因（如配置目录未挂载），非空时界面上该实例只读 */
  note?: string
}

/** nginx 环境检测结果：一次返回全部可用实例 */
export interface NginxDetectResult {
  /** 是否检测到至少一个实例 */
  ok: boolean
  /** 全部可用实例 */
  instances: NginxInstance[]
  /** 检测过程中的非致命信息（如 Docker 无权限被跳过） */
  warnings?: string[]
  /** 完全没有实例时的错误提示 */
  error?: string
}

/** nginx 文件加载请求 */
export interface NginxLoadRequest {
  serverId: string
  /** 部署方式 */
  mode: NginxDeployMode
  /** Docker 容器名 */
  containerName?: string
  /** 配置目录（conf.d） */
  confDir: string
}

/** 一个配置文件（含解析结果；解析失败时降级文本编辑） */
export interface NginxConfFile {
  /** 文件名 */
  fileName: string
  /** 原始文本 */
  content: string
  /** 解析出的指令树；null 表示无法保真解析（文本模式编辑） */
  ast: NginxDirectiveLite[] | null
}

/** 指令树的精简传输结构（与主进程 NgxDirective 一致） */
export interface NginxDirectiveLite {
  name: string
  args: string[]
  block?: NginxDirectiveLite[]
  commentsBefore?: string[]
}

/** nginx 保存请求（走安全链：外部改动检查 → 备份 → 写入 → nginx -t → 失败自动回滚） */
export interface NginxSaveRequest {
  serverId: string
  mode: NginxDeployMode
  containerName?: string
  /** 配置目录 */
  confDir: string
  /** 文件名 */
  fileName: string
  /** 新内容（序列化后的完整文件文本） */
  content: string
  /** 渲染层加载时的原内容（用于检测期间被他人修改） */
  originContent: string
}

/** nginx 保存结果 */
export interface NginxSaveResult {
  /** 是否成功写入且校验通过 */
  ok: boolean
  /** nginx -t 是否通过 */
  testOk: boolean
  /** 校验/执行输出（失败时含错误行信息） */
  output: string
  /** 自动备份的文件名 */
  backupName?: string
  /** 失败原因（含已自动回滚的提示） */
  error?: string
}

/** nginx 校验/重载请求 */
export interface NginxActionRequest {
  serverId: string
  mode: NginxDeployMode
  containerName?: string
}

/** nginx 校验/重载结果 */
export interface NginxActionResult {
  ok: boolean
  /** 命令输出 */
  output: string
}

/** 备份条目 */
export interface NginxBackupItem {
  /** 备份文件名 */
  name: string
  /** 备份时间（来自文件名时间戳，格式 yyyyMMdd-HHmmss） */
  time: string
  /** 字节数 */
  size: number
}

/** 备份列表请求 */
export interface NginxBackupListRequest {
  serverId: string
  confDir: string
  fileName: string
}

/** 回滚请求（回滚前当前文件也会自动备份） */
export interface NginxRollbackRequest {
  serverId: string
  confDir: string
  fileName: string
  /** 备份文件名 */
  backupName: string
}

// ============ 快速部署 ============

/** 部署步骤类型：localCmd=本地命令 upload=上传文件/目录 remoteCmd=远程命令 probe=启动探针（轮询直到就绪） */
export type DeployStepType = 'localCmd' | 'upload' | 'remoteCmd' | 'probe'

/** 上传步骤模式：fixed=按方案配置的固定文件列表上传 pickAtRun=每次部署弹窗现选本轮文件（不固定包名，代发场景） */
export type DeployUploadMode = 'fixed' | 'pickAtRun'

/** 部署步骤（持久化，按序执行） */
export interface DeployStep {
  /** 唯一 ID */
  id: string
  /** 步骤类型 */
  type: DeployStepType
  /** 步骤名称（时间线展示） */
  name: string
  /** 是否启用（禁用的步骤执行时跳过） */
  enabled: boolean
  /** 本地命令（type=localCmd，如 npm run build） */
  command?: string
  /** 本地命令工作目录（type=localCmd，缺省为应用目录） */
  cwd?: string
  /** 上传模式（type=upload，缺省 fixed；pickAtRun 时 localPaths 不用配置，部署时弹窗现选） */
  uploadMode?: DeployUploadMode
  /** 本地文件/目录绝对路径列表（type=upload，可多个；目录会递归上传） */
  localPaths?: string[]
  /** 远端目标目录绝对路径（type=upload，如 /tmp/yst-deploy） */
  remotePath?: string
  /** 远程命令模板（type=remoteCmd，支持 {remoteFile} {fileName} {date} {time} 占位符；type=probe 复用此字段存探测命令，仅支持 {date} {time}） */
  remoteCommand?: string
  /** 探针轮询间隔秒（type=probe，缺省 3） */
  probeIntervalSec?: number
  /** 探针超时秒（type=probe，超时判步骤失败；0=一直等，缺省 120） */
  probeTimeoutSec?: number
  /**
   * 目标服务器 ID 列表（type=upload 取第一台；type=remoteCmd/probe 逐台串行执行；缺省/空数组用方案主服务器；localCmd 忽略）。
   * remoteCmd/probe 的元素也可以是手填的 SSH 主机名（跳板机场景的内网机）：不在服务器列表里的值
   * 会经方案主服务器 ssh 中转执行，包/文件无需进内网机（适合"拉镜像并重启"类脚本）。
   */
  serverIds?: string[]
}

/** 部署结果：done=全部成功 failed=步骤失败 canceled=用户取消 */
export type DeployRunOutcome = 'done' | 'failed' | 'canceled'

/** 部署方案分组（独立于服务器分组，只在部署中心使用） */
export interface DeployGroup {
  /** 唯一 ID */
  id: string
  /** 分组名 */
  name: string
  /** 排序序号（小的在前） */
  order: number
}

/** 部署方案（持久化单元：一条有序的步骤流水线） */
export interface DeployProfile {
  /** 唯一 ID */
  id: string
  /** 方案名称 */
  name: string
  /** 主服务器 ID（步骤未指定目标时使用） */
  serverId: string
  /** 所属部署分组 ID（左栏归类展示，空串表示未分组） */
  groupId: string
  /** 部署步骤（有序） */
  steps: DeployStep[]
  /** 创建时间（毫秒时间戳） */
  createdAt: number
  /** 最后修改时间（毫秒时间戳） */
  updatedAt: number
  /** 最后部署时间（毫秒时间戳，0 表示从未部署；成功/失败/取消都会记录） */
  lastRunAt: number
  /** 最后一次部署的结果（从未部署时为空） */
  lastRunResult?: DeployRunOutcome
}

/** 上传步骤的本次运行临时覆盖（不写回方案配置，仅本次部署生效——「代发/每次现选包」场景） */
export interface DeployStepOverride {
  /** 被覆盖的上传步骤 ID */
  stepId: string
  /** 临时本地文件/目录路径列表（覆盖该步骤配置的 localPaths） */
  localPaths?: string[]
  /** 临时远端目标目录（覆盖该步骤配置的 remotePath） */
  remotePath?: string
}

/** 部署启动请求（含上传步骤的本次运行临时覆盖；不带覆盖时完全按方案配置执行） */
export interface DeployRunRequest {
  /** 部署方案 ID */
  id: string
  /** 上传步骤临时覆盖列表（按步骤 ID 对应；非上传步骤的条目忽略） */
  stepOverrides?: DeployStepOverride[]
}

/** 部署启动结果（过程经 deploy:progress 事件推送） */
export interface DeployRunResult {
  /** 是否成功启动 */
  ok: boolean
  /** 本次运行 ID */
  runId?: string
  /** 失败原因 */
  error?: string
}

/** 部署事件种类 */
export type DeployRunEventKind =
  | 'runStart' // 部署开始
  | 'stepStart' // 步骤开始
  | 'stepLog' // 步骤输出（本地/远程命令的 stdout/stderr）
  | 'probeRetry' // 探针单次未通过（渲染层合并为一条等待行，避免逐条刷屏）
  | 'uploadProgress' // 上传进度
  | 'stepDone' // 步骤成功
  | 'stepFail' // 步骤失败（流水线中止）
  | 'runDone' // 全部完成
  | 'runFail' // 部署失败（某步骤失败后）
  | 'runCancel' // 部署取消

/** 部署进度事件（'deploy:progress' 推送的数据） */
export interface DeployRunEvent {
  /** 运行 ID */
  runId: string
  /** 方案 ID */
  profileId: string
  /** 事件种类 */
  kind: DeployRunEventKind
  /** 步骤序号（对应方案 steps 下标，从 0 开始） */
  stepIndex?: number
  /** 目标主机显示名（多服务器步骤区分日志归属；本地命令无） */
  host?: string
  /** 文本内容（stepLog 的输出 / stepFail 的摘要） */
  text?: string
  /** 输出流（stepLog 时有效） */
  stream?: 'stdout' | 'stderr'
  /** 上传已传字节（uploadProgress） */
  transferredBytes?: number
  /** 上传总字节（uploadProgress） */
  totalBytes?: number
  /** 耗时毫秒（stepDone 为单步耗时 / runDone 为总耗时） */
  durationMs?: number
  /** 错误信息（stepFail / runFail） */
  error?: string
  /** 总步骤数（runStart） */
  totalSteps?: number
  /** 方案名（runStart） */
  profileName?: string
  /** 探针已尝试次数（probeRetry） */
  attempt?: number
  /** 探针本台已等待毫秒（probeRetry） */
  elapsedMs?: number
}

/** 部署最近一次运行的持久化记录（每方案仅一份，主进程落盘，重启后部署中心仍能回放时间线与日志） */
export interface DeployLastRunRecord {
  /** 运行 ID */
  runId: string
  /** 方案 ID */
  profileId: string
  /** 结局状态（持久化的都是已结束的运行） */
  status: DeployRunOutcome
  /** 开始时间戳 */
  startedAt: number
  /** 事件流（超限时主进程会丢弃最旧的事件） */
  events: DeployRunEvent[]
}

// ============ 部署方案导入导出 ============

/**
 * 部署方案导出文件（跨机器搬运固化流程）。
 * 纯配置形式：不含任何服务器关联与凭据——主服务器与步骤里指向本机服务器的目标在导出时剔除，
 * 命令文本原样保留；导入后到编辑器里重新选服务器即可跑。
 */
export interface DeployExportFile {
  /** 固定标识 yst-deploy-export（导入时校验文件来源） */
  kind: 'yst-deploy-export'
  /** 格式版本（当前 1；结构不兼容变更时递增） */
  version: number
  /** 导出时间（毫秒时间戳） */
  exportedAt: number
  /** 导出的方案条目（单方案导出 1 条；导出全部为全量） */
  profiles: DeployExportProfile[]
}

/** 导出文件里的方案条目（DeployProfile 去掉运行态与服务器关联） */
export interface DeployExportProfile {
  /** 方案名称 */
  name: string
  /** 所属部署分组名（空串=未分组；导入时按名称合并，不存在则新建） */
  groupName: string
  /** 部署步骤（有序；步骤 id 导入时重新生成） */
  steps: DeployStep[]
}

/** 部署方案导出请求（保存路径已由渲染层经系统对话框选好） */
export interface DeployExportRequest {
  /** 导出文件保存路径 */
  filePath: string
  /** 要导出的方案 ID 列表（导出全部时传所有 ID） */
  profileIds: string[]
}

/** 部署方案导出结果 */
export interface DeployExportResult {
  /** 写入文件的方案条数 */
  count: number
}

/** 部署方案导入请求（文件路径已由渲染层经系统对话框选好，可多选） */
export interface DeployImportRequest {
  /** 导出文件路径列表 */
  files: string[]
}

/** 导入成功的方案条目 */
export interface DeployImportedProfile {
  /** 落库后的方案 ID */
  id: string
  /** 落库后的方案名（与已有方案同名时已自动改名） */
  name: string
  /** 文件内的原方案名（未改名时省略） */
  renamedFrom?: string
}

/** 部署方案导入结果（只新增不覆盖：同名自动加序号后缀；单个文件/条目损坏不影响其余导入） */
export interface DeployImportResult {
  /** 导入后的全量应用数据（渲染层直接刷新状态） */
  data: AppData
  /** 成功导入的方案（按文件顺序） */
  imported: DeployImportedProfile[]
  /** 每个失败文件/条目的原因（非导出格式、结构损坏等） */
  errors: string[]
}

/** 应用设置 */
export interface AppSettings {
  /** 界面主题 */
  uiTheme: UiTheme
  /** 终端字体族 */
  fontFamily: string
  /** 终端字号 */
  fontSize: number
  /** 终端配色主题 */
  terminalTheme: TerminalThemeName
  /** 终端光标样式 */
  cursorStyle: 'block' | 'bar' | 'underline'
  /** 选中终端文本即复制 */
  copyOnSelect: boolean
  /** 默认下载目录（sz / SFTP 下载落盘位置） */
  downloadDir: string
  /** SFTP 同时传输任务数 */
  transferConcurrency: number
  /** SSH keepalive 心跳间隔（秒），0 为关闭 */
  keepaliveInterval: number
  /** 终端断线后是否自动重连 */
  autoReconnect: boolean
  /** 启动时恢复上次打开的标签页 */
  restoreTabs: boolean
  /** 传输完成后发系统通知 */
  notifyOnDone: boolean
  /** 资源告警总开关（连接中的服务器后台低频采集，超阈值弹系统通知） */
  alertEnabled: boolean
  /** CPU 使用率告警阈值（百分比；同一项持续超高只提醒一次，回落后再次越线才重新提醒） */
  alertCpuPercent: number
  /** 内存使用率告警阈值（百分比，0=不检查） */
  alertMemPercent: number
  /** 磁盘使用率告警阈值（百分比，逐挂载点检查，0=不检查） */
  alertDiskPercent: number
  /** AI 助手开关 */
  aiEnabled: boolean
  /** OpenAI 兼容端点根地址（如 https://api.deepseek.com/v1） */
  aiBaseUrl: string
  /** 模型名 */
  aiModel: string
  /** AI 系统提示词（空 = 内置默认） */
  aiSystemPrompt: string
}

/** 服务器保存请求（明文密码仅在保存时传输，主进程加密后落盘） */
export interface ServerSaveRequest {
  /** 服务器配置（新建时 encrypted* 为空） */
  server: ServerConfig
  /** 明文密码（用户输入了新密码时传；未传则沿用已存的密文） */
  plainPassword?: string
  /** 明文私钥口令（同上） */
  plainPassphrase?: string
}

/** 连接测试请求（不落盘，弹窗里点"测试连接"用） */
export interface ConnectTestRequest {
  /** 主机地址 */
  host: string
  /** SSH 端口 */
  port: number
  /** 用户名 */
  username: string
  /** 认证方式 */
  authMethod: AuthMethod
  /** 明文密码 */
  plainPassword?: string
  /** 私钥文件路径 */
  privateKeyPath?: string
  /** 私钥口令明文 */
  plainPassphrase?: string
  /** 跳板机服务器 ID（已保存的服务器，连接与测试都经此中转） */
  jumpServerId?: string
  /** 已存服务器 ID：编辑时未输入新密码/口令，则用该服务器已存凭据测试 */
  serverId?: string
}

/** 单 ID 请求参数（删除/启停等） */
export interface IdRequest {
  /** 目标 ID */
  id: string
}

/** 系统文件选择/保存对话框请求（渲染层经 window.api 调用，主进程弹系统对话框） */
export interface DialogPickerRequest {
  /** 对话框标题 */
  title?: string
  /** 是否允许多选（仅"打开"对话框有效） */
  multiple?: boolean
  /** 对话框初始定位路径 */
  defaultPath?: string
  /** 扩展名过滤（如 { name: '部署方案', extensions: ['json'] }） */
  filters?: { name: string; extensions: string[] }[]
}

// ============ 会话导入 ============

/** 导入来源：xshell=Xshell 会话文件(.xsh)，finalshell=FinalShell 连接库(connections.json) */
export type ImportSource = 'xshell' | 'finalshell'

/** 会话导入请求 */
export interface ImportSessionsRequest {
  /** 导入来源 */
  source: ImportSource
  /** xshell：若干 .xsh 文件路径；finalshell：单个 connections.json 路径 */
  files: string[]
}

/** 会话导入结果 */
export interface ImportSessionsResult {
  /** 成功导入数量 */
  count: number
  /** 归入的分组名 */
  groupName: string
  /** 密码未导入（需手动补填）的数量 */
  needPassword: number
  /** 失败项说明 */
  errors: string[]
}

// ============ 广播与队列 ============

/** 命令广播参数（发往某服务器全部终端会话） */
export interface TerminalBroadcastRequest {
  /** 服务器配置 ID（sessionIds 未传时：广播到该服务器全部终端会话） */
  serverId: string
  /** 要发送的内容 */
  data: string
  /** 精确目标会话列表（分屏同步输入用；传入时 serverId 被忽略，只发这些会话） */
  sessionIds?: string[]
}

/** 传输队列暂停/恢复参数 */
export interface TransferQueueRequest {
  /** true=暂停派发新任务（进行中的继续），false=恢复 */
  paused: boolean
}

/** 密钥生成请求 */
export interface KeypairGenerateRequest {
  /** 算法：ed25519 或 rsa */
  algorithm: 'ed25519' | 'rsa'
  /** RSA 位数（algorithm=rsa 时有效） */
  rsaBits: number
  /** 私钥口令（可空） */
  passphrase: string
  /** 保存目录（不存在则创建），生成 <目录>/id_<算法> 与 .pub */
  dir: string
}

/** 密钥生成结果 */
export interface KeypairGenerateResult {
  ok: boolean
  /** 私钥绝对路径 */
  privateKeyPath?: string
  /** 错误信息 */
  error?: string
}

/** 应用全部持久化数据（config.json 的结构） */
export interface AppData {
  /** 服务器列表 */
  servers: ServerConfig[]
  /** 分组列表 */
  groups: ServerGroup[]
  /** 快速命令列表 */
  quickCommands: QuickCommand[]
  /** 密码库条目 */
  credentials: CredentialItem[]
  /** 端口转发规则列表 */
  forwards: ForwardRule[]
  /** 部署方案列表 */
  deployProfiles: DeployProfile[]
  /** 部署方案分组列表（与服务器分组独立） */
  deployGroups: DeployGroup[]
  /** 批量执行历史（最近使用的命令） */
  batchHistory: BatchHistoryItem[]
  /** 应用设置 */
  settings: AppSettings
}

// ============ 连接与标签页 ============

/** 连接状态 */
export type ConnStatus = 'connecting' | 'connected' | 'disconnected' | 'reconnecting' | 'error'

/** 标签页类型：terminal=终端 sftp=文件 monitor=监控 forward=隧道 deploy=部署中心 docker=容器管理 logs=日志跟踪 batch=批量执行 */
export type TabType = 'terminal' | 'sftp' | 'monitor' | 'forward' | 'deploy' | 'docker' | 'logs' | 'batch'

/** 标签页信息（渲染进程内部状态，同步展示用） */
export interface TabInfo {
  /** 标签页唯一 ID */
  id: string
  /** 标签类型 */
  tabType: TabType
  /** 关联服务器 ID */
  serverId: string
  /** 标签标题 */
  title: string
  /** exec 终端命令（容器终端等场景：terminal 类型标签打开时执行该命令而非 shell） */
  execCommand?: string
  /** 是否固定（排在最前，不随"关闭其他/关闭全部"关闭） */
  pinned?: boolean
  /** 分屏布局（无 = 单终端；leaf 的 sessionId 即终端会话 ID，主进程 term:open 一次一个） */
  panes?: PaneLayout
}

/** 分屏布局：叶子 = 一个终端会话 */
export interface PaneLeaf {
  /** 节点类型：叶子 */
  type: 'leaf'
  /** 终端会话 ID（term:open 的 terminalId） */
  sessionId: string
}

/** 分屏布局：一次拆分（两棵子树；MVP 均分渲染，方向由根部拆分决定） */
export interface PaneSplit {
  /** 节点类型：拆分 */
  type: 'split'
  /** 拆分方向：h=左右 v=上下 */
  dir: 'h' | 'v'
  /** 第一棵子树 */
  first: PaneLayout
  /** 第二棵子树 */
  second: PaneLayout
}

/** 分屏布局节点 */
export type PaneLayout = PaneLeaf | PaneSplit

/** 连接请求参数 */
export interface ConnectRequest {
  /** 服务器配置 ID */
  serverId: string
}

/** 连接结果 */
export interface ConnectResult {
  /** 是否成功 */
  ok: boolean
  /** 失败时的错误信息 */
  error?: string
}

// ============ 终端 ============

/** 打开终端会话参数 */
export interface OpenTerminalRequest {
  /** 服务器配置 ID */
  serverId: string
  /** 终端会话 ID（由渲染进程生成，标签页 ID 同值） */
  terminalId: string
  /** 终端列数 */
  cols: number
  /** 终端行数 */
  rows: number
}

/** 向终端写入用户输入参数 */
export interface TerminalInput {
  /** 终端会话 ID */
  terminalId: string
  /** 用户输入内容 */
  data: string
}

/** 终端尺寸变更参数 */
export interface TerminalResize {
  /** 终端会话 ID */
  terminalId: string
  /** 列数 */
  cols: number
  /** 行数 */
  rows: number
}

// ============ SFTP ============

/** 文件类型：dir=目录 file=文件 link=软链接 other=其他 */
export type FileType = 'dir' | 'file' | 'link' | 'other'

/** SFTP 目录项 */
export interface FileEntry {
  /** 文件名 */
  name: string
  /** 类型 */
  fileType: FileType
  /** 大小（字节，目录为 0） */
  size: number
  /** 修改时间（毫秒时间戳） */
  mtime: number
  /** 权限字符串，如 rwxr-xr-x */
  permissions: string
  /** 软链接指向的目标路径 */
  symlinkTarget?: string
}

/** SFTP 列目录参数 */
export interface SftpListRequest {
  /** 服务器配置 ID */
  serverId: string
  /** 目标目录绝对路径 */
  path: string
}

/** SFTP 单路径操作参数（重命名/删除/新建目录/进入） */
export interface SftpPathRequest {
  /** 服务器配置 ID */
  serverId: string
  /** 目标绝对路径 */
  path: string
}

/** SFTP 重命名参数 */
export interface SftpRenameRequest {
  /** 服务器配置 ID */
  serverId: string
  /** 原路径 */
  oldPath: string
  /** 新路径 */
  newPath: string
}

/** 传输方向：upload=上传 download=下载 */
export type TransferDirection = 'upload' | 'download'

/** 传输任务状态 */
export type TransferStatus = 'queued' | 'transferring' | 'done' | 'failed' | 'canceled'

/** 传输任务（一次文件的上传或下载） */
export interface TransferTask {
  /** 任务 ID（主进程生成） */
  id: string
  /** 服务器配置 ID */
  serverId: string
  /** 方向 */
  direction: TransferDirection
  /** 本地绝对路径 */
  localPath: string
  /** 远端绝对路径 */
  remotePath: string
  /** 文件名 */
  fileName: string
  /** 总字节数 */
  totalBytes: number
  /** 已传输字节数 */
  transferredBytes: number
  /** 状态 */
  status: TransferStatus
  /** 错误信息 */
  error?: string
}

/** 新建传输任务参数 */
export interface TransferCreateRequest {
  /** 服务器配置 ID */
  serverId: string
  /** 方向 */
  direction: TransferDirection
  /** 本地文件/目录绝对路径（上传目录时递归上传） */
  localPath: string
  /** 远端目标目录绝对路径（必须已存在） */
  remotePath: string
}

/** 取消传输参数 */
export interface TransferCancelRequest {
  /** 任务 ID */
  transferId: string
}

/** SFTP stat 结果（用于面板初始化取 home 目录等场景） */
export interface SftpStatResult {
  /** 是否目录 */
  isDir: boolean
  /** 绝对路径（解析软链接后） */
  realpath: string
}

// ============ SFTP 在线编辑 ============

/** SFTP 读文件请求（在线编辑：读小文本文件全文） */
export interface SftpReadFileRequest {
  /** 服务器配置 ID */
  serverId: string
  /** 文件绝对路径 */
  path: string
}

/** SFTP 读文件结果（内容 + 冲突检测基准） */
export interface SftpReadFileResult {
  /** 文件全文（UTF-8 文本；二进制/非 UTF-8 在主进程报错拦截，不给渲染层） */
  content: string
  /** 文件字节数 */
  size: number
  /** 读取时的修改时间（秒；保存时比对，防止覆盖他人改动） */
  mtimeSec: number
}

/** SFTP 写文件请求（编辑器保存） */
export interface SftpWriteFileRequest {
  /** 服务器配置 ID */
  serverId: string
  /** 文件绝对路径 */
  path: string
  /** 新内容全文 */
  content: string
  /** 读取时的修改时间（秒）；与服务器当前值不一致且未 force 时返回 conflict */
  originMtimeSec: number
  /** true=跳过冲突检测强制覆盖（用户在冲突确认框选了"覆盖"） */
  force?: boolean
}

/** SFTP 写文件结果 */
export interface SftpWriteFileResult {
  /** 是否成功 */
  ok: boolean
  /** true=读取之后文件在服务器上被改过（未强制覆盖时返回，让用户决定） */
  conflict?: boolean
  /** 写入成功后的新修改时间（秒；编辑器继续以此为下一次保存的冲突检测基准） */
  mtimeSec?: number
  /** 失败原因 */
  error?: string
}

// ============ 端口转发 ============

/**
 * 转发类型（与 Xshell 惯例一致）：
 * - local 本地转发（出站）：本机监听 listenPort，数据经 SSH 服务器发往 targetHost:targetPort
 * - remote 远程转发（入站）：SSH 服务器监听 listenPort，数据转发到本机 targetHost:targetPort
 */
export type ForwardType = 'local' | 'remote'

/** 转发规则（持久化） */
export interface ForwardRule {
  /** 唯一 ID */
  id: string
  /** 所属服务器 ID */
  serverId: string
  /** 转发类型 */
  forwardType: ForwardType
  /** 监听地址：local 时为本机绑定地址（如 127.0.0.1），remote 时为服务器上绑定地址 */
  listenHost: string
  /** 监听端口 */
  listenPort: number
  /** 目标地址：local 时为从服务器可达的地址，remote 时为从本机可达的地址 */
  targetHost: string
  /** 目标端口 */
  targetPort: number
  /** 是否随服务器连接自动启动 */
  autoStart: boolean
}

/** 转发规则保存参数 */
export interface ForwardSaveRequest {
  /** 规则内容（id 为空串表示新建） */
  rule: ForwardRule
}

/** 转发规则运行状态 */
export type ForwardRuntimeStatus = 'stopped' | 'running' | 'error'

/** 转发规则运行信息（事件推送） */
export interface ForwardRuntime {
  /** 规则 ID */
  ruleId: string
  /** 运行状态 */
  status: ForwardRuntimeStatus
  /** 错误信息 */
  error?: string
  /** 已转发的连接数 */
  connectionCount: number
}

// ============ 监控 ============

/** 服务器监控快照 */
export interface MonitorSnapshot {
  /** 服务器配置 ID */
  serverId: string
  /** 采集时间（毫秒时间戳） */
  timestamp: number
  /** CPU 使用率（0-100） */
  cpuPercent: number
  /** 内存总量（字节） */
  memTotal: number
  /** 内存已用（字节） */
  memUsed: number
  /** 交换分区总量（字节） */
  swapTotal: number
  /** 交换分区已用（字节） */
  swapUsed: number
  /** 1 分钟负载 */
  load1: number
  /** 5 分钟负载 */
  load5: number
  /** 15 分钟负载 */
  load15: number
  /** 运行时长（秒） */
  uptimeSec: number
  /** 磁盘使用列表 */
  disks: DiskUsage[]
  /** 网卡实时速率（采集间隔内平均） */
  networks: NetRate[]
}

/** 磁盘使用情况 */
export interface DiskUsage {
  /** 挂载点 */
  mount: string
  /** 总量（字节） */
  total: number
  /** 已用（字节） */
  used: number
}

/** 网卡速率 */
export interface NetRate {
  /** 网卡名 */
  name: string
  /** 下行速率（字节/秒） */
  rxBytesPerSec: number
  /** 上行速率（字节/秒） */
  txBytesPerSec: number
}

/** 监控开关参数 */
export interface MonitorToggleRequest {
  /** 服务器配置 ID */
  serverId: string
  /** 是否开启采集 */
  enabled: boolean
  /** 采集间隔（秒） */
  intervalSec: number
}

// ============ Docker 可视化 ============

/** Docker 环境检测结果 */
export interface DockerDetectResult {
  /** docker 是否可用（已安装且当前用户有权访问） */
  ok: boolean
  /** docker 版本号（如 24.0.7），未安装时为空 */
  version: string
  /** 不可用原因：ok=正常 not-installed=未安装 no-permission=无权限 error=其他错误 */
  reason: 'ok' | 'not-installed' | 'no-permission' | 'error'
  /** 附带错误信息（reason=error 时） */
  error?: string
}

/** 容器信息（docker ps -a --format json 解析结果，stats 为并行采集的实时占用） */
export interface DockerContainer {
  /** 容器 ID（完整 64 位哈希，操作/日志/exec 均用它定位） */
  id: string
  /** 容器名（不带开头斜杠） */
  name: string
  /** 镜像名 */
  image: string
  /** 运行状态：running/exited/paused/created/restarting/removing/dead */
  state: string
  /** 状态原文（docker ps 的 Status 列，如 Up 3 days / Exited (137) 2 hours ago） */
  statusText: string
  /** 端口映射原文（如 0.0.0.0:80->80/tcp, 443->443/tcp），空为未映射 */
  ports: string
  /** compose 项目名（来自 label com.docker.compose.project，非 compose 容器为空） */
  composeProject: string
  /** 创建时间（毫秒时间戳，解析失败为 0） */
  createdAt: number
  /** CPU 使用率（0-100，docker stats 采集；未运行/采集失败无值） */
  cpuPercent?: number
  /** 内存已用（字节） */
  memUsedBytes?: number
  /** 内存限制（字节，无限制时无值） */
  memLimitBytes?: number
}

/** 容器操作请求 */
export interface DockerActionRequest {
  /** 服务器配置 ID */
  serverId: string
  /** 容器 ID */
  containerId: string
  /** 操作：start=启动 stop=停止 restart=重启 remove=删除 */
  action: 'start' | 'stop' | 'restart' | 'remove'
}

/** 容器操作结果 */
export interface DockerActionResult {
  /** 是否成功 */
  ok: boolean
  /** 失败时的错误信息（docker 命令 stderr） */
  error?: string
}

/** 容器日志流开启请求 */
export interface DockerLogsRequest {
  /** 服务器配置 ID */
  serverId: string
  /** 容器 ID */
  containerId: string
  /** 初始回溯行数 */
  tail: number
}

/** 容器日志流关闭请求 */
export interface DockerLogsCloseRequest {
  /** 日志流 key（格式 serverId:containerId，与 docker:logs 事件一致） */
  logKey: string
}

/** 打开 exec 终端参数（带 pty 执行单条命令，容器终端等场景） */
export interface OpenExecTerminalRequest {
  /** 服务器配置 ID */
  serverId: string
  /** 终端会话 ID（渲染进程生成，与标签页 ID 同值） */
  terminalId: string
  /** 列数 */
  cols: number
  /** 行数 */
  rows: number
  /** 要执行的命令（如 docker exec -it <容器> sh） */
  command: string
}

/** 镜像信息（docker images -a --format json） */
export interface DockerImage {
  /** 镜像 ID（完整 64 位） */
  id: string
  /** 仓库名（悬空镜像为 '<none>'） */
  repository: string
  /** tag（悬空为 '<none>'） */
  tag: string
  /** 磁盘占用（字节） */
  sizeBytes: number
  /** 创建时间（毫秒时间戳，解析失败 0） */
  createdAt: number
  /** 是否被容器引用（按容器列表 image 字段精确匹配统计） */
  inUse: boolean
}

/** 镜像操作请求：remove=删除（被引用时会失败） pull=拉取/更新（进度走 docker:pull 事件） */
export interface DockerImageActionRequest {
  /** 服务器配置 ID */
  serverId: string
  /** 镜像引用（repository:tag 或镜像 ID） */
  ref: string
  /** 操作 */
  action: 'remove' | 'pull'
}

/** 清理请求（悬空镜像 / 未使用卷） */
export interface DockerPruneRequest {
  /** 服务器配置 ID */
  serverId: string
  /** 清理目标：images=悬空镜像 volumes=未使用卷 */
  target: 'images' | 'volumes'
}

/** 清理结果（reclaimedText 为 docker 输出的释放量原文，如 "412MB"） */
export interface DockerPruneResult {
  /** 是否成功 */
  ok: boolean
  /** 失败错误 */
  error?: string
  /** 释放空间原文（成功时） */
  reclaimedText: string
}

/** 卷信息（docker volume ls --format json + 关联容器） */
export interface DockerVolume {
  /** 卷名 */
  name: string
  /** 驱动（local 等） */
  driver: string
  /** 挂载点（宿主机路径） */
  mountpoint: string
  /** 关联容器名列表（docker volume ls 的 Links 解析，未挂载为空） */
  links: string[]
}

/** 卷操作请求：remove=删除指定卷（使用中会失败） prune=清理全部未使用卷 */
export interface DockerVolumeActionRequest {
  /** 服务器配置 ID */
  serverId: string
  /** 卷名（prune 时忽略） */
  name: string
  /** 操作 */
  action: 'remove' | 'prune'
}

/** 网络信息（docker network inspect 解析） */
export interface DockerNetworkInfo {
  /** 网络 ID */
  id: string
  /** 网络名 */
  name: string
  /** 驱动（bridge/host/null） */
  driver: string
  /** 子网（host/none 无） */
  subnet: string
  /** 接入容器（名字 -> IP） */
  containers: Array<{ name: string; ip: string }>
  /** 是否预设网络（bridge/host/none，不可删除） */
  builtin: boolean
}

/** 网络操作请求（remove=删除自定义网络） */
export interface DockerNetworkActionRequest {
  /** 服务器配置 ID */
  serverId: string
  /** 网络 ID */
  networkId: string
  /** 操作 */
  action: 'remove'
}

/** 容器详情（docker inspect 解析，详情抽屉展示） */
export interface DockerContainerDetail {
  /** 容器 ID（完整） */
  id: string
  /** 容器名 */
  name: string
  /** 镜像 */
  image: string
  /** 状态原文 */
  statusText: string
  /** 创建时间（毫秒） */
  createdAt: number
  /** 重启策略（no/always/unless-stopped/on-failure） */
  restartPolicy: string
  /** 网络名与 IP（"web-stack_default (172.18.0.2)"） */
  network: string
  /** 端口映射明细 */
  ports: string[]
  /** 挂载明细（"源 -> 目标 (rw/ro)"） */
  mounts: string[]
  /** 环境变量（K=V 原文数组） */
  env: string[]
  /** 启动命令（entrypoint + cmd 拼接） */
  command: string
  /** 还原出的 docker run 命令（复制用，还原不了的部分省略） */
  runCommand: string
  /** 实时资源（采集失败无值） */
  cpuPercent?: number
  memUsedBytes?: number
  memLimitBytes?: number
  /** 累计网络下行/上行（字节） */
  netRxBytes?: number
  netTxBytes?: number
}

/** 容器详情请求 */
export interface DockerInspectRequest {
  /** 服务器配置 ID */
  serverId: string
  /** 容器 ID */
  containerId: string
}

/** 事件流开关请求（后台 docker events 流，容器异常退出系统通知的数据源） */
export interface DockerEventsToggleRequest {
  /** 服务器配置 ID */
  serverId: string
  /** 是否监听 */
  enabled: boolean
}

// ============ Zmodem ============

/** Zmodem 会话开始事件（rz 等待用户选文件，或 sz 准备下载） */
export interface ZmodemStart {
  /** 终端会话 ID */
  terminalId: string
  /** 方向：send=对方 rz 要发文件，recv=对方 sz 要发文件给我们 */
  mode: 'send' | 'recv'
}

/** Zmodem 文件项（sz 下载时对端声明的文件） */
export interface ZmodemFile {
  /** 文件名 */
  name: string
  /** 大小（字节） */
  size: number
}

/** Zmodem 上传请求（用户选好文件后调用） */
export interface ZmodemSendRequest {
  /** 终端会话 ID */
  terminalId: string
  /** 要上传的本地文件绝对路径列表 */
  filePaths: string[]
}

/** Zmodem 操作（接受/拒绝/取消） */
export interface ZmodemActionRequest {
  /** 终端会话 ID */
  terminalId: string
  /** accept=接收下载，refuse=拒绝，cancel=取消进行中的传输 */
  action: 'accept' | 'refuse' | 'cancel'
}

// ============ 日志跟踪（tail -F 可视化） ============

/** 日志跟踪会话开启请求 */
export interface LogTailRequest {
  /** 服务器 ID */
  serverId: string
  /** 跟踪会话 ID（渲染端生成，事件以此路由回归属视图） */
  sessionId: string
  /** 日志文件绝对路径 */
  path: string
  /** 打开时回读的行数（tail -n） */
  headLines: number
}

/** 日志会话操作请求（停止/暂停/恢复共用） */
export interface LogSessionRequest {
  /** 跟踪会话 ID */
  sessionId: string
}

// ============ 跨服务器批量执行 ============

/** 批量执行请求 */
export interface BatchRunRequest {
  /** 本次运行 ID */
  runId: string
  /** 目标服务器 ID 列表 */
  serverIds: string[]
  /** 要执行的命令（exec 无 tty，交互式命令/sudo 输密码不支持） */
  command: string
  /** 单机超时秒数（超时 kill 通道并标记 timeout） */
  timeoutSec: number
}

/** 单台服务器的执行状态 */
export interface BatchServerState {
  /** 服务器 ID */
  serverId: string
  /** 运行状态 */
  status: 'pending' | 'running' | 'success' | 'error' | 'timeout'
  /** 退出码（未结束为 null） */
  exitCode: number | null
  /** 耗时毫秒（未结束为 0） */
  durationMs: number
  /** 已收到的输出（stdout+stderr 合流，超上限截头） */
  output: string
}

/** 批量执行进度事件（每台服务器输出增量/状态变化时推） */
export interface BatchProgressEvent {
  /** 本次运行 ID */
  runId: string
  /** 全部服务器的当前状态（全量快照，渲染端整体替换） */
  states: BatchServerState[]
}

/** 批量执行历史条目（config.json 落盘，最近 50 条） */
export interface BatchHistoryItem {
  /** 命令内容 */
  command: string
  /** 最近一次执行时间（毫秒时间戳） */
  lastUsedAt: number
  /** 累计执行次数 */
  usedCount: number
}

// ============ AI 运维助手 ============

/** AI 问答模式：explain=解释选中文本 command=自然语言生成命令 */
export type AiChatMode = 'explain' | 'command'

/** AI 问答请求 */
export interface AiChatRequest {
  /** 请求 ID（事件回推以此匹配） */
  requestId: string
  /** 模式 */
  mode: AiChatMode
  /** 选中文本（explain 模式） */
  selection?: string
  /** 自然语言描述（command 模式） */
  question?: string
  /** 是否附带目标服务器系统信息（uname -a；需 serverId 且已连接，默认关） */
  includeOsInfo?: boolean
  /** 采集系统信息的目标服务器 ID */
  serverId?: string
}

/** AI 问答结果事件 */
export interface AiChatResultEvent {
  /** 请求 ID */
  requestId: string
  /** 回答内容（含 ```bash 代码块） */
  content: string
  /** 是否成功 */
  ok: boolean
  /** 失败原因 */
  error?: string
}

/** AI 配置保存请求（明文 API Key 仅在保存时传输，主进程 DPAPI 加密落盘） */
export interface AiConfigSaveRequest {
  /** 是否启用 */
  enabled: boolean
  /** OpenAI 兼容端点根地址 */
  baseUrl: string
  /** 模型名 */
  model: string
  /** 系统提示词（空 = 内置默认） */
  systemPrompt: string
  /** 明文 API Key（不传/空串 = 保留已存密钥） */
  plainApiKey?: string
  /** 清除已存 API Key */
  clearApiKey?: boolean
}

/** AI 配置状态（渲染层只看到是否已配置，看不到密钥本身） */
export interface AiStatus {
  /** 是否已保存 API Key */
  hasKey: boolean
}

// ============ 事件信封（主进程 -> 渲染进程推送） ============

/** 推送事件主题 */
export type EventTopic =
  | 'terminal:data'      // 终端输出 { terminalId, data }
  | 'terminal:exit'      // 终端退出 { terminalId, reason }
  | 'conn:status'        // 连接状态变化 { serverId, status, error }
  | 'sftp:progress'      // 传输进度 { 任务 TransferTask }
  | 'forward:runtime'    // 转发规则运行状态 { ForwardRuntime }
  | 'monitor:snapshot'   // 监控快照 { MonitorSnapshot }
  | 'zmodem:start'       // Zmodem 会话开始 { ZmodemStart }
  | 'zmodem:progress'    // Zmodem 传输进度 { terminalId, fileName, transferred, total }
  | 'zmodem:end'         // Zmodem 结束 { terminalId, ok, error }
  | 'deploy:progress'    // 部署进度 { DeployRunEvent }
  | 'docker:logs'        // 容器日志输出 { logKey, data }
  | 'docker:logs-end'    // 容器日志流结束 { logKey, reason }
  | 'docker:pull'        // 镜像拉取进度行 { key, line }
  | 'docker:pull-end'    // 镜像拉取结束 { key, ok, error }
  | 'logs:data'          // 日志跟踪输出 { sessionId, data }
  | 'logs:exit'          // 日志跟踪结束 { sessionId, reason }
  | 'batch:progress'     // 批量执行进度 { BatchProgressEvent }
  | 'ai:result'          // AI 问答结果 { AiChatResultEvent }

/** 事件信封：所有主进程推送复用同一个 IPC channel */
export interface EventEnvelope<T = unknown> {
  /** 事件主题 */
  topic: EventTopic
  /** 事件数据 */
  payload: T
}

/** 终端输出事件数据 */
export interface TerminalDataEvent {
  /** 终端会话 ID */
  terminalId: string
  /** 输出内容 */
  data: string
}

/** 容器日志输出事件数据 */
export interface DockerLogsEvent {
  /** 日志流 key（serverId:containerId） */
  logKey: string
  /** 日志内容（原始文本块） */
  data: string
}

/** 日志跟踪输出事件数据 */
export interface LogDataEvent {
  /** 跟踪会话 ID */
  sessionId: string
  /** 增量日志文本 */
  data: string
}

/** 日志跟踪结束事件数据 */
export interface LogExitEvent {
  /** 跟踪会话 ID */
  sessionId: string
  /** 结束原因（tail 退出/连接断开/手动停止） */
  reason: string
}

/** 容器日志流结束事件数据 */
export interface DockerLogsEndEvent {
  /** 日志流 key */
  logKey: string
  /** 结束原因 */
  reason: string
}

/** 终端退出事件数据 */
export interface TerminalExitEvent {
  /** 终端会话 ID */
  terminalId: string
  /** 退出原因 */
  reason: string
}

/** 连接状态变化事件数据 */
export interface ConnStatusEvent {
  /** 服务器配置 ID */
  serverId: string
  /** 最新状态 */
  status: ConnStatus
  /** 错误信息 */
  error?: string
}

/** Zmodem 进度事件数据 */
export interface ZmodemProgressEvent {
  /** 终端会话 ID */
  terminalId: string
  /** 当前文件名 */
  fileName: string
  /** 已传输字节 */
  transferred: number
  /** 总字节 */
  total: number
}

/** Zmodem 结束事件数据 */
export interface ZmodemEndEvent {
  /** 终端会话 ID */
  terminalId: string
  /** 是否成功 */
  ok: boolean
  /** 错误信息 */
  error?: string
}
