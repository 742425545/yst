import { Notification } from 'electron'
import { StringDecoder } from 'string_decoder'
import type { Client, ClientChannel } from 'ssh2'
import type {
  DockerActionRequest,
  DockerActionResult,
  DockerContainer,
  DockerContainerDetail,
  DockerDetectResult,
  DockerImage,
  DockerImageActionRequest,
  DockerInspectRequest,
  DockerLogsRequest,
  DockerNetworkActionRequest,
  DockerNetworkInfo,
  DockerPruneRequest,
  DockerPruneResult,
  DockerVolume,
  DockerVolumeActionRequest
} from '@shared/types'
import { connectionManager } from './connection-manager'
import { getMainWindow } from '../window'
import { inspectToRunCommand, type InspectJson } from './docker-run-gen'

/** 一路容器日志流的运行态 */
interface LogStream {
  /** 日志流 key（serverId:containerId） */
  logKey: string
  /** 服务器配置 ID */
  serverId: string
  /** exec 通道（docker logs -f 常驻） */
  channel: ClientChannel | null
}

/** 一路事件流的运行态 */
interface EventStream {
  /** exec 通道（docker events 常驻） */
  channel: ClientChannel | null
  /** 跨 chunk 行缓冲 */
  buf: string
  /** 跨 chunk UTF-8 解码器（多字节字符在块边界被切断会乱码） */
  dec: StringDecoder
}

/** docker ps --format json 单行解析后的原始结构（仅取用到的字段） */
interface RawPsItem {
  ID: string
  Names: string
  Image: string
  State: string
  Status: string
  Ports: string
  CreatedAt: string
  Labels: string
}

/** docker events --format json 单行原始结构 */
interface RawEventItem {
  Type?: string
  Action?: string
  Actor?: { ID?: string; Attributes?: Record<string, string> }
  time?: number
  timeNano?: number
}

/** exec 命令执行结果 */
interface ExecResult {
  /** 合并后的标准输出 */
  stdout: string
  /** 标准错误 */
  stderr: string
  /** 退出码（拿不到为 -1） */
  code: number
}

/** 容器实时占用（docker stats 单行解析） */
interface RawStatsItem {
  Container?: string
  CPUPerc?: string
  MemUsage?: string
  NetIO?: string
}

/** 用户主动操作（stop/restart/rm）时间戳：die 事件在窗口内不弹系统通知 */
const RECENT_OP_MS = 10_000

/** Docker 容器 ID/名称安全字符集（防远端 shell 注入） */
const SAFE_DOCKER_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/

/** 校验容器标识（抛错，调用方按各自返回风格处理） */
function assertSafeContainerId(id: string): string {
  if (typeof id !== 'string' || !SAFE_DOCKER_ID_RE.test(id)) throw new Error('非法的容器 ID')
  return id
}

/** tail 行数归一化：有限整数并限制在 1..2000 */
function normalizeTail(tail: unknown): number {
  const n = Number(tail)
  if (!Number.isFinite(n)) return 200
  return Math.min(2000, Math.max(1, Math.floor(n)))
}

/** 命令采集默认超时（毫秒） */
const EXEC_TIMEOUT_MS = 30_000

/**
 * Docker 容器管理服务：全部走 docker CLI 的 exec 通道（--format '{{json .}}' 拿结构化输出），
 * 不依赖 Docker socket / API，服务器零改动。事件/日志为常驻流，其余按需执行。
 */
class DockerService {
  /** 日志流 key -> 运行态 */
  private readonly logStreams = new Map<string, LogStream>()
  /** 事件流 serverId -> 运行态 */
  private readonly eventStreams = new Map<string, EventStream>()
  /** 近期用户主动操作容器 ID -> 时间戳（防 stop 触发 die 误报通知） */
  private readonly recentOps = new Map<string, number>()
  /** 事件推送（ipc 层注入） */
  emit: ((topic: string, payload: unknown) => void) | null = null

  /**
   * 环境检测：docker 是否安装、当前用户是否有访问权限。
   * 权限验证用一次真实 docker ps（比 getent group docker 更可靠，还能顺带暴露其它错误）。
   */
  async detect(serverId: string): Promise<DockerDetectResult> {
    let client: Client
    try {
      client = await connectionManager.ensure(serverId)
    } catch (e) {
      return { ok: false, version: '', reason: 'error', error: `SSH 连接失败：${String(e)}` }
    }
    // 第一步：命令是否存在
    const ver = await this.execCapture(client, 'docker --version')
    if (ver.code !== 0) {
      return { ok: false, version: '', reason: 'not-installed' }
    }
    const version = parseDockerVersion(ver.stdout)
    // 第二步：当前用户能否访问 daemon
    const probe = await this.execCapture(client, `docker ps --format '{{json .}}'`)
    if (probe.code !== 0) {
      if (/permission denied|permissiondenied/i.test(probe.stderr)) {
        return { ok: false, version, reason: 'no-permission' }
      }
      // daemon 未运行（Cannot connect to the Docker daemon）等
      return { ok: false, version, reason: 'error', error: probe.stderr.trim() || `docker ps 退出码 ${probe.code}` }
    }
    return { ok: true, version, reason: 'ok' }
  }

  /** 容器列表（含已停止），并行采集实时占用（失败不影响列表） */
  async list(serverId: string): Promise<DockerContainer[]> {
    const client = await connectionManager.ensure(serverId)
    const r = await this.execCapture(client, `docker ps -a --no-trunc --format '{{json .}}'`)
    if (r.code !== 0) {
      throw new Error(r.stderr.trim() || `docker ps 退出码 ${r.code}`)
    }
    const containers: DockerContainer[] = []
    for (const line of r.stdout.split('\n')) {
      const t = line.trim()
      if (!t) continue
      let raw: RawPsItem
      try {
        raw = JSON.parse(t) as RawPsItem
      } catch {
        continue // 单行解析失败跳过，不影响整体
      }
      containers.push({
        id: raw.ID,
        name: raw.Names.replace(/^\//, ''),
        image: raw.Image,
        state: raw.State,
        statusText: raw.Status,
        ports: raw.Ports ?? '',
        composeProject: parseComposeProject(raw.Labels),
        createdAt: parseDockerCreatedAt(raw.CreatedAt)
      })
    }
    // stats 采集约需 2s（docker stats 首个采样周期），失败/超时静默跳过
    try {
      const stats = await this.collectStats(client)
      for (const c of containers) {
        const s = stats.get(c.id)
        if (!s) continue
        c.cpuPercent = s.cpuPercent
        c.memUsedBytes = s.memUsedBytes
        c.memLimitBytes = s.memLimitBytes
      }
    } catch {
      /* stats 失败不影响列表 */
    }
    return containers
  }

  /** 容器生命周期操作（等命令结束，把 stderr 作为错误返回） */
  async action(req: DockerActionRequest): Promise<DockerActionResult> {
    // containerId 来自列表行；以字母数字校验防注入（ID 只含 hex，compose 名也可能出现在此？——列表传的是完整 ID）
    if (typeof req.containerId !== 'string' || !SAFE_DOCKER_ID_RE.test(req.containerId)) {
      return { ok: false, error: '非法的容器 ID' }
    }
    const cmdMap: Record<DockerActionRequest['action'], string> = {
      start: `docker start ${req.containerId}`,
      stop: `docker stop ${req.containerId}`,
      restart: `docker restart ${req.containerId}`,
      // 强制删除：运行中的容器也能删（UI 侧有"输入容器名确认"防线，等价 Docker Desktop 行为）
      remove: `docker rm -f ${req.containerId}`
    }
    // 记录主动操作：窗口内该容器的 die 事件不弹系统通知
    this.recentOps.set(req.containerId, Date.now())
    if (this.recentOps.size > 50) {
      const now = Date.now()
      for (const [k, v] of this.recentOps) {
        if (now - v > RECENT_OP_MS) this.recentOps.delete(k)
      }
    }
    const client = await connectionManager.ensure(req.serverId)
    const r = await this.execCapture(client, cmdMap[req.action])
    if (r.code !== 0) {
      return { ok: false, error: r.stderr.trim() || `docker ${req.action} 退出码 ${r.code}` }
    }
    return { ok: true }
  }

  // ============ 镜像 ============

  /** 镜像列表（含悬空），inUse 按容器列表 Image 字段精确/前缀匹配 */
  async images(serverId: string): Promise<DockerImage[]> {
    const client = await connectionManager.ensure(serverId)
    const r = await this.execCapture(client, `docker images -a --no-trunc --format '{{json .}}'`)
    if (r.code !== 0) {
      throw new Error(r.stderr.trim() || `docker images 退出码 ${r.code}`)
    }
    // 容器引用集合（Image 字段可能是 repo:tag 或镜像 ID）
    let usingImages = new Set<string>()
    try {
      const ps = await this.execCapture(client, `docker ps -a --format '{{.Image}}'`)
      usingImages = new Set(ps.stdout.split('\n').map((s) => s.trim()).filter(Boolean))
    } catch {
      /* 拿不到引用信息时 inUse 全 false */
    }
    const usingList = [...usingImages]
    const list: DockerImage[] = []
    for (const line of r.stdout.split('\n')) {
      const t = line.trim()
      if (!t) continue
      let raw: { ID: string; Repository: string; Tag: string; Size: string; CreatedAt: string }
      try {
        raw = JSON.parse(t) as typeof raw
      } catch {
        continue
      }
      const ref = `${raw.Repository}:${raw.Tag}`
      list.push({
        id: raw.ID,
        repository: raw.Repository,
        tag: raw.Tag,
        sizeBytes: parseDockerSize(raw.Size),
        createdAt: parseDockerCreatedAt(raw.CreatedAt),
        inUse: usingImages.has(ref) || usingList.some((u) => raw.ID.startsWith(u) || u.startsWith(raw.ID))
      })
    }
    return list
  }

  /** 镜像操作：remove=同步返回结果；pull=流式（进度推 docker:pull 事件，结束后 docker:pull-end） */
  async imageAction(req: DockerImageActionRequest): Promise<DockerActionResult> {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9:@._/\-]*$/.test(req.ref)) {
      return { ok: false, error: '非法的镜像引用' }
    }
    const client = await connectionManager.ensure(req.serverId)
    if (req.action === 'remove') {
      const r = await this.execCapture(client, `docker rmi ${req.ref}`)
      if (r.code !== 0) return { ok: false, error: r.stderr.trim() || `docker rmi 退出码 ${r.code}` }
      return { ok: true }
    }
    // pull：流式转发（docker pull 进度带 \r 刷新，按 \r/\n 切行推关键行）；
    // 失败（网络/不存在）时 close 前 stderr 已逐行推送，渲染端能看到原因
    const key = `${req.serverId}:${req.ref}`
    const stream = await new Promise<ClientChannel>((resolve, reject) => {
      client.exec(`docker pull ${req.ref}`, (err, s) => (err ? reject(err) : resolve(s)))
    })
    let exitCode = -1
    const decOut = new StringDecoder('utf8')
    const decErr = new StringDecoder('utf8')
    stream
      .on('exit', (c: number | null) => (exitCode = c ?? -1))
      .on('data', (d: Buffer) => this.feedPull(key, decOut.write(d)))
      .on('close', () => {
        const restOut = decOut.end()
        if (restOut) this.feedPull(key, restOut)
        const restErr = decErr.end()
        if (restErr) this.feedPull(key, restErr)
        const tail = this.pullBuf.get(key)
        if (tail?.trim()) this.emit?.('docker:pull', { key, line: tail })
        this.pullBuf.delete(key)
        this.emit?.('docker:pull-end', { key, ok: exitCode === 0 })
      })
    // 客户端模式 stderr 走独立子流（channel.on('stderr') 是服务端 API，收不到）
    stream.stderr?.on('data', (d: Buffer) => this.feedPull(key, decErr.write(d)))
    return { ok: true }
  }

  /** pull 输出切块分行推送（\r 与 \n 都当行分隔，docker 进度条用 \r 原地刷新） */
  private pullBuf = new Map<string, string>()
  private feedPull(key: string, chunk: string): void {
    const all = (this.pullBuf.get(key) ?? '') + chunk
    const parts = all.split(/[\r\n]+/)
    this.pullBuf.set(key, parts.pop() ?? '')
    for (const line of parts) {
      if (line.trim()) this.emit?.('docker:pull', { key, line })
    }
  }

  /** 清理悬空镜像 / 未使用卷 */
  async prune(req: DockerPruneRequest): Promise<DockerPruneResult> {
    const client = await connectionManager.ensure(req.serverId)
    const cmd = req.target === 'images' ? 'docker image prune -f' : 'docker volume prune -f'
    const r = await this.execCapture(client, cmd)
    if (r.code !== 0) {
      return { ok: false, error: r.stderr.trim() || `退出码 ${r.code}`, reclaimedText: '' }
    }
    const m = /Total reclaimed space:\s*(.+)/i.exec(r.stdout)
    return { ok: true, reclaimedText: m ? m[1].trim() : '' }
  }

  // ============ 卷 ============

  /**
   * 卷列表。
   * docker volume ls 的 Links 字段是 "N/A" 或引用计数，不是容器名——照它解析会让每个卷都显示有引用，
   * 删除与「清理未使用卷」永久不可用。改成用 docker ps 的挂载列表反查哪些容器挂了该卷。
   */
  async volumes(serverId: string): Promise<DockerVolume[]> {
    const client = await connectionManager.ensure(serverId)
    const r = await this.execCapture(client, `docker volume ls --format '{{json .}}'`)
    if (r.code !== 0) {
      throw new Error(r.stderr.trim() || `docker volume ls 退出码 ${r.code}`)
    }
    // 容器名 -> 挂载串；挂载串形如 "卷名,/host/path:/容器路径"（bind 是绝对路径，命名卷不含分隔符）
    const users = new Map<string, string[]>()
    try {
      const ps = await this.execCapture(client, `docker ps -a --no-trunc --format '{{.Names}}\t{{.Mounts}}'`)
      for (const line of ps.stdout.split('\n')) {
        const tab = line.indexOf('\t')
        if (tab < 0) continue
        const name = line.slice(0, tab).trim()
        const mounts = line.slice(tab + 1).trim()
        if (!name || !mounts) continue
        for (const m of mounts.split(',')) {
          const src = m.trim().split(':')[0]
          if (!src || src.startsWith('/') || src.startsWith('\\')) continue
          const list = users.get(src) ?? []
          if (!list.includes(name)) list.push(name)
          users.set(src, list)
        }
      }
    } catch {
      /* 拿不到引用信息时 links 为空（不因此判成"使用中"） */
    }
    const list: DockerVolume[] = []
    for (const line of r.stdout.split('\n')) {
      const t = line.trim()
      if (!t) continue
      let raw: { Name: string; Driver: string; Mountpoint: string }
      try {
        raw = JSON.parse(t) as typeof raw
      } catch {
        continue
      }
      list.push({
        name: raw.Name,
        driver: raw.Driver,
        mountpoint: raw.Mountpoint,
        links: users.get(raw.Name) ?? []
      })
    }
    return list
  }

  /** 卷操作：remove 指定卷（使用中会失败）；prune 清理全部未使用 */
  async volumeAction(req: DockerVolumeActionRequest): Promise<DockerActionResult> {
    if (req.action === 'prune') {
      const r = await this.prune({ serverId: req.serverId, target: 'volumes' })
      return { ok: r.ok, error: r.error }
    }
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(req.name)) {
      return { ok: false, error: '非法的卷名' }
    }
    const client = await connectionManager.ensure(req.serverId)
    const r = await this.execCapture(client, `docker volume rm ${req.name}`)
    if (r.code !== 0) {
      return { ok: false, error: r.stderr.trim() || `docker volume rm 退出码 ${r.code}` }
    }
    return { ok: true }
  }

  // ============ 网络 ============

  /** 网络列表（一次 inspect all 拿子网与接入容器；单个网络 inspect 失败跳过） */
  async networks(serverId: string): Promise<DockerNetworkInfo[]> {
    const client = await connectionManager.ensure(serverId)
    const r = await this.execCapture(client, `docker network inspect $(docker network ls -q) --format '{{json .}}' 2>/dev/null`)
    if (r.code !== 0 && !r.stdout.trim()) {
      throw new Error(r.stderr.trim() || `docker network inspect 退出码 ${r.code}`)
    }
    const list: DockerNetworkInfo[] = []
    for (const line of r.stdout.split('\n')) {
      const t = line.trim()
      if (!t.startsWith('{')) continue
      let raw: {
        Id?: string
        Name?: string
        Driver?: string
        IPAM?: { Config?: Array<{ Subnet?: string }> }
        Containers?: Record<string, { Name?: string; IPv4Address?: string }>
      }
      try {
        raw = JSON.parse(t) as typeof raw
      } catch {
        continue
      }
      if (!raw.Name) continue
      list.push({
        id: (raw.Id ?? '').slice(0, 12),
        name: raw.Name,
        driver: raw.Driver ?? '',
        subnet: raw.IPAM?.Config?.[0]?.Subnet ?? '',
        containers: Object.values(raw.Containers ?? {})
          .map((c) => ({ name: c.Name ?? '', ip: (c.IPv4Address ?? '').split('/')[0] }))
          .filter((c) => c.name),
        builtin: raw.Name === 'bridge' || raw.Name === 'host' || raw.Name === 'none'
      })
    }
    return list
  }

  /** 网络操作：删除自定义网络（预设网络 docker 自身会拒绝） */
  async networkAction(req: DockerNetworkActionRequest): Promise<DockerActionResult> {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(req.networkId)) {
      return { ok: false, error: '非法的网络 ID' }
    }
    const client = await connectionManager.ensure(req.serverId)
    const r = await this.execCapture(client, `docker network rm ${req.networkId}`)
    if (r.code !== 0) {
      return { ok: false, error: r.stderr.trim() || `docker network rm 退出码 ${r.code}` }
    }
    return { ok: true }
  }

  // ============ 容器详情 ============

  /** 容器详情（docker inspect + 单容器实时 stats） */
  async inspect(req: DockerInspectRequest): Promise<DockerContainerDetail> {
    const containerId = assertSafeContainerId(req.containerId)
    const client = await connectionManager.ensure(req.serverId)
    const r = await this.execCapture(client, `docker inspect ${containerId} --format '{{json .}}'`)
    if (r.code !== 0) {
      throw new Error(r.stderr.trim() || '容器不存在或已删除')
    }
    let insp: InspectJson & {
      State?: { Status?: string; Health?: { Status?: string } }
      Created?: string
      Mounts?: Array<{ Type?: string; Source?: string; Name?: string; Destination?: string; RW?: boolean }>
      NetworkSettings?: {
        Ports?: Record<string, Array<{ HostIp?: string; HostPort?: string }> | null>
        Networks?: Record<string, { IPAddress?: string }>
      }
    }
    try {
      insp = JSON.parse(r.stdout.trim()) as typeof insp
    } catch {
      throw new Error('inspect 输出解析失败')
    }
    const status = [insp.State?.Status ?? '', insp.State?.Health?.Status ? `(${insp.State.Health.Status})` : '']
      .filter(Boolean)
      .join(' ')
    // 端口（NetworkSettings.Ports 为权威；HostConfig.PortBindings 不含运行时分配）
    const ports: string[] = []
    for (const [cport, hosts] of Object.entries(insp.NetworkSettings?.Ports ?? {})) {
      if (!hosts) continue
      for (const h of hosts) {
        if (!h.HostPort) continue
        const prefix = h.HostIp && h.HostIp !== '0.0.0.0' ? `${h.HostIp}:` : ''
        ports.push(`${prefix}${h.HostPort} → ${cport}`)
      }
    }
    // 挂载（bind 用 Source，volume 用 Name）
    const mounts = (insp.Mounts ?? []).map((m) => {
      const src = m.Type === 'volume' ? (m.Name ?? '') : (m.Source ?? '')
      return `${src} → ${m.Destination ?? ''} (${m.RW === false ? '只读' : '读写'})`
    })
    // 网络（取第一个）
    const netEntry = Object.entries(insp.NetworkSettings?.Networks ?? {})[0]
    const network = netEntry ? `${netEntry[0]} (${netEntry[1].IPAddress ?? ''})` : ''
    // 单容器 stats（失败忽略）
    let stats: { cpuPercent?: number; memUsedBytes?: number; memLimitBytes?: number } = {}
    try {
      const sr = await this.execCapture(client, `docker stats --no-stream --no-trunc --format '{{json .}}' ${containerId}`)
      const sraw = JSON.parse(sr.stdout.trim().split('\n')[0] ?? '{}') as RawStatsItem
      stats = parseStatsLine(sraw)
    } catch {
      /* 详情里 stats 缺省 */
    }
    const entry = [...(insp.Config?.Entrypoint ?? []), ...(insp.Config?.Cmd ?? [])].join(' ')
    return {
      id: containerId,
      name: (insp.Name ?? '').replace(/^\//, ''),
      image: insp.Config?.Image ?? '',
      statusText: status,
      createdAt: insp.Created ? Date.parse(insp.Created) || 0 : 0,
      restartPolicy: insp.HostConfig?.RestartPolicy?.Name ?? 'no',
      network,
      ports,
      mounts,
      env: insp.Config?.Env ?? [],
      command: entry,
      runCommand: inspectToRunCommand(insp),
      ...stats
    }
  }

  // ============ 事件流 ============

  /** 事件流启停操作序号：快速连续开关时让旧请求自动失效（避免泄漏常驻 docker events） */
  private readonly eventTokens = new Map<string, number>()

  private bumpEventToken(serverId: string): number {
    const token = (this.eventTokens.get(serverId) ?? 0) + 1
    this.eventTokens.set(serverId, token)
    return token
  }

  /**
   * 开/关事件流（docker events 常驻）。
   * 容器 die 事件：非用户近期主动操作的，弹系统通知（Electron Notification）。
   */
  async toggleEvents(serverId: string, enabled: boolean): Promise<void> {
    const token = this.bumpEventToken(serverId)
    if (!enabled) {
      const st = this.eventStreams.get(serverId)
      if (st) {
        this.eventStreams.delete(serverId)
        this.safeClose(st.channel)
      }
      return
    }
    if (this.eventStreams.has(serverId)) return // 已在监听
    try {
      const client = await connectionManager.ensure(serverId)
      if (this.eventTokens.get(serverId) !== token) return
      const stream = await new Promise<ClientChannel>((resolve, reject) => {
        client.exec(`docker events --format '{{json .}}'`, (err, s) => (err ? reject(err) : resolve(s)))
      })
      if (this.eventTokens.get(serverId) !== token || this.eventStreams.has(serverId)) {
        this.safeClose(stream)
        return
      }
      const st: EventStream = { channel: stream, buf: '', dec: new StringDecoder('utf8') }
      this.eventStreams.set(serverId, st)
      stream
        .on('error', () => undefined)
        .on('data', (d: Buffer) => {
          st.buf += st.dec.write(d)
          let idx: number
          while ((idx = st.buf.indexOf('\n')) >= 0) {
            const line = st.buf.slice(0, idx).trim()
            st.buf = st.buf.slice(idx + 1)
            if (line) this.handleEventLine(serverId, line)
          }
        })
        .on('close', () => {
          // 非用户主动关闭（连接断开）时才清理；重连后由视图重新 toggle
          if (this.eventStreams.get(serverId)?.channel === stream) {
            this.eventStreams.delete(serverId)
          }
        })
    } catch (e) {
      if (this.eventTokens.get(serverId) === token) console.warn('启动 docker events 失败', e)
    }
  }

  /** 解析一行 docker events json（异常退出通知；页面级事件列表已按用户要求移除） */
  private handleEventLine(serverId: string, line: string): void {
    let raw: RawEventItem
    try {
      raw = JSON.parse(line) as RawEventItem
    } catch {
      return
    }
    // 异常退出通知：容器 die 且非近期用户主动操作（stop/restart/rm 后 10s 内不弹）、
    // 且退出码非 0（一次性任务容器正常跑完不算异常）
    if (raw.Type !== 'container' || raw.Action !== 'die' || !raw.Actor?.ID) return
    const lastOp = this.recentOps.get(raw.Actor.ID) ?? 0
    if (Date.now() - lastOp <= RECENT_OP_MS) return
    if (raw.Actor.Attributes?.exitCode === '0') return
    const cfg = connectionManager.getServerConfig(serverId)
    const name = raw.Actor.Attributes?.name || raw.Actor.ID.slice(0, 12)
    const exitCode = raw.Actor.Attributes?.exitCode
    const title = `容器异常退出 · ${cfg ? cfg.name : '服务器'}`
    const body = `${name} 已退出${exitCode ? `（exit ${exitCode}）` : ''}`
    try {
      const n = new Notification({ title, body })
      n.on('click', () => getMainWindow()?.show())
      n.show()
    } catch (e) {
      console.warn('系统通知发送失败', e)
    }
  }

  // ============ 日志流 ============

  /**
   * 开启容器日志流（docker logs -f -t --tail N）：
   * 同一 logKey 重复开启先关旧的；stdout/stderr 都推（容器的输出两路都可能有）。
   */
  /** 正在建立日志流的 logKey（防并发重复开启泄漏旧通道） */
  private readonly startingLogs = new Set<string>()

  async startLogs(req: DockerLogsRequest): Promise<void> {
    const containerId = assertSafeContainerId(req.containerId)
    const tail = normalizeTail(req.tail)
    const logKey = `${req.serverId}:${containerId}`
    if (this.startingLogs.has(logKey)) return // 同一容器正在开启中：复用进行中的请求
    this.closeExistingLog(logKey)
    this.startingLogs.add(logKey)
    try {
      const client = await connectionManager.ensure(req.serverId)
      const cmd = `docker logs -f -t --tail ${tail} ${containerId}`
      const stream = await new Promise<ClientChannel>((resolve, reject) => {
        client.exec(cmd, (err, s) => (err ? reject(err) : resolve(s)))
      })
      // 等待通道期间抽屉已关闭（stopLogs 扑空）：直接关掉，不再注册
      if (this.pendingLogStops.delete(logKey)) {
        this.safeClose(stream)
        return
      }
      if (this.logStreams.has(logKey)) {
        this.safeClose(stream)
        return
      }
      const dec = new StringDecoder('utf8')
      const st: LogStream = { logKey, serverId: req.serverId, channel: stream }
      this.logStreams.set(logKey, st)
      stream.on('error', () => undefined)
      stream.on('data', (d: Buffer) => this.emit?.('docker:logs', { logKey, data: dec.write(d) }))
      // 客户端模式 stderr 走独立子流（channel.on('stderr') 是服务端 API，收不到）
      stream.stderr?.on('data', (d: Buffer) => this.emit?.('docker:logs', { logKey, data: dec.write(d) }))
      stream.on('close', () => {
        // 只要是通道关闭（容器删除/日志被截断/断线）都通知渲染端结束该流
        if (this.logStreams.get(logKey)?.channel === stream) {
          this.logStreams.delete(logKey)
          this.emit?.('docker:logs-end', { logKey, reason: '日志流已结束' })
        }
      })
    } finally {
      this.startingLogs.delete(logKey)
      this.pendingLogStops.delete(logKey)
    }
  }

  /** 关闭一路日志流（关闭抽屉时调用；不推 logs-end，渲染端自己知道关了） */
  stopLogs(logKey: string): void {
    // 流还在建立中：记下，startLogs 拿到通道后直接关闭（否则会泄漏一路 docker logs -f）
    if (!this.closeExistingLog(logKey) && this.startingLogs.has(logKey)) this.pendingLogStops.add(logKey)
  }

  /** 关掉已存在的日志流；不存在返回 false */
  private closeExistingLog(logKey: string): boolean {
    const st = this.logStreams.get(logKey)
    if (!st) return false
    this.logStreams.delete(logKey)
    this.safeClose(st.channel)
    return true
  }

  /** 建立期间收到关闭请求的日志流（startLogs 通道就绪后直接关） */
  private readonly pendingLogStops = new Set<string>()

  /** 服务器断开：清理该服务器全部日志/事件流并通知（重连后由用户重新打开） */
  onServerDisconnected(serverId: string): void {
    for (const [key, st] of [...this.logStreams]) {
      if (st.serverId !== serverId) continue
      this.logStreams.delete(key)
      this.safeClose(st.channel)
      this.emit?.('docker:logs-end', { logKey: key, reason: '连接已断开' })
    }
    // 正在建立中的日志流也标记取消：通道到达后直接关闭
    for (const key of this.startingLogs) {
      if (key.startsWith(`${serverId}:`)) this.pendingLogStops.add(key)
    }
    this.bumpEventToken(serverId)
    const ev = this.eventStreams.get(serverId)
    if (ev) {
      this.eventStreams.delete(serverId)
      this.safeClose(ev.channel)
    }
  }

  /** 关闭 exec 通道（通道可能已断开，静默） */
  private safeClose(channel: ClientChannel | null): void {
    if (!channel) return
    try {
      channel.close()
    } catch {
      /* 通道可能已断开 */
    }
  }

  // ============ 内部工具 ============

  /** 采集全部运行容器实时占用（docker stats --no-stream） */
  private async collectStats(client: Client): Promise<Map<string, { cpuPercent?: number; memUsedBytes?: number; memLimitBytes?: number }>> {
    const r = await this.execCapture(client, `docker stats --no-stream --no-trunc --format '{{json .}}'`)
    const map = new Map<string, { cpuPercent?: number; memUsedBytes?: number; memLimitBytes?: number }>()
    for (const line of r.stdout.split('\n')) {
      const t = line.trim()
      if (!t.startsWith('{')) continue
      try {
        const raw = JSON.parse(t) as RawStatsItem
        const id = raw.Container ?? ''
        if (!id) continue
        const parsed = parseStatsLine(raw)
        if (parsed.cpuPercent !== undefined) map.set(id, parsed)
      } catch {
        continue
      }
    }
    return map
  }

  /** 执行命令并收集输出/退出码（30 秒超时，避免远端命令挂起拖死 UI） */
  private execCapture(client: Client, cmd: string): Promise<ExecResult> {
    return new Promise<ExecResult>((resolve) => {
      let settled = false
      let stream: ClientChannel | null = null
      let stdout = ''
      let stderr = ''
      let code = -1
      const done = (): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({ stdout, stderr, code })
      }
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        try {
          stream?.close()
          stream?.destroy()
        } catch {
          /* ignore */
        }
        resolve({ stdout, stderr: stderr || '命令执行超时（30 秒）', code: -1 })
      }, EXEC_TIMEOUT_MS)
      client.exec(cmd, (err, s) => {
        if (err) {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve({ stdout: '', stderr: err.message, code: -1 })
          return
        }
        if (settled) {
          try {
            s.close()
          } catch {
            /* ignore */
          }
          return
        }
        stream = s
        const decOut = new StringDecoder('utf8')
        const decErr = new StringDecoder('utf8')
        s.on('error', () => done())
        s.on('data', (d: Buffer) => (stdout += decOut.write(d)))
        s.on('exit', (c: number | null) => (code = c ?? -1))
        s.on('close', () => {
          const restOut = decOut.end()
          if (restOut) stdout += restOut
          const restErr = decErr.end()
          if (restErr) stderr += restErr
          done()
        })
        // 客户端模式 stderr 走独立子流（channel.on('stderr') 是服务端 API，收不到）
        s.stderr?.on('data', (d: Buffer) => (stderr += decErr.write(d)))
      })
    })
  }
}

/** docker stats 单行解析（CPUPerc "3.12%"，MemUsage "84MiB / 512MiB"，NetIO "1.2GB / 340MB"） */
function parseStatsLine(raw: RawStatsItem): {
  cpuPercent?: number
  memUsedBytes?: number
  memLimitBytes?: number
  netRxBytes?: number
  netTxBytes?: number
} {
  const cpu = parseFloat(raw.CPUPerc ?? '')
  const parts = (raw.MemUsage ?? '').split('/')
  const used = parts[0]?.trim()
  const limit = parts[1]?.trim()
  const netParts = (raw.NetIO ?? '').split('/')
  const netRx = netParts[0]?.trim()
  const netTx = netParts[1]?.trim()
  const out: ReturnType<typeof parseStatsLine> = {}
  if (!Number.isNaN(cpu)) out.cpuPercent = cpu
  const ub = used ? parseDockerSize(used) : NaN
  if (!Number.isNaN(ub) && ub > 0) out.memUsedBytes = ub
  const lb = limit ? parseDockerSize(limit) : NaN
  if (!Number.isNaN(lb) && lb > 0) out.memLimitBytes = lb
  const rb = netRx ? parseDockerSize(netRx) : NaN
  if (!Number.isNaN(rb) && rb > 0) out.netRxBytes = rb
  const tb = netTx ? parseDockerSize(netTx) : NaN
  if (!Number.isNaN(tb) && tb > 0) out.netTxBytes = tb
  return out
}

/** 从 "Docker version 24.0.7, build xxx" 提取版本号 */
function parseDockerVersion(out: string): string {
  const m = /Docker version (\S+?)(?:,|$)/.exec(out)
  return m ? m[1] : ''
}

/** Labels 串（k=v,v）里取 compose 项目名，无则空串 */
function parseComposeProject(labels: string): string {
  if (!labels) return ''
  for (const kv of labels.split(',')) {
    const idx = kv.indexOf('=')
    if (idx < 0) continue
    if (kv.slice(0, idx).trim() === 'com.docker.compose.project') return kv.slice(idx + 1).trim()
  }
  return ''
}

/** docker 的 CreatedAt（"2026-11-30 10:24:01 +0000 UTC"）转毫秒时间戳，失败 0 */
function parseDockerCreatedAt(s: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) ([+-])(\d{2})(\d{2})/.exec(s)
  if (!m) return 0
  const [, y, mo, d, h, mi, se, sign, tzh, tzm] = m
  const utc = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(se))
  const offset = (Number(tzh) * 60 + Number(tzm)) * 60 * 1000
  return utc - (sign === '-' ? -offset : offset)
}

/**
 * docker 人类可读大小转字节：兼容二进制（KiB/MiB/GiB）与十进制（kB/MB/GB），"0B"/"187MB"/"1.2GiB"。
 * 认不了的返回 NaN。
 */
function parseDockerSize(s: string): number {
  const m = /^\s*([\d.]+)\s*([KMGTPE]?i?B)\s*$/i.exec(s)
  if (!m) return NaN
  const n = parseFloat(m[1])
  const unit = m[2].toLowerCase()
  const table: Record<string, number> = {
    b: 1,
    kb: 1e3, kib: 1024,
    mb: 1e6, mib: 1024 ** 2,
    gb: 1e9, gib: 1024 ** 3,
    tb: 1e12, tib: 1024 ** 4,
    pb: 1e15, pib: 1024 ** 5,
    eb: 1e18, eib: 1024 ** 6
  }
  const mult = table[unit]
  return mult === undefined ? NaN : Math.round(n * mult)
}

export const dockerService = new DockerService()
