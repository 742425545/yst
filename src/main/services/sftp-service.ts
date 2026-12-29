import { promises as fsp, statSync, existsSync, mkdirSync, unlinkSync } from 'fs'
import { basename, dirname, join, resolve, sep, posix } from 'path'
import type { SFTPWrapper } from 'ssh2'
import type {
  FileEntry,
  FileType,
  SftpListRequest,
  SftpPathRequest,
  SftpReadFileRequest,
  SftpReadFileResult,
  SftpRenameRequest,
  SftpWriteFileRequest,
  SftpWriteFileResult,
  TransferCreateRequest,
  TransferTask
} from '@shared/types'
import { sanitizeDownloadName } from '@shared/path-utils'
import { connectionManager } from './connection-manager'
import { configStore } from '../store/config-store'
import { modeToRwx } from './fs-utils'
import { withTimeout } from '../util/timeout'

/** 目录排最前，其余按 类型序 + 文件名 排（比较器两个方向必须一致，否则顺序不稳定） */
function fileRank(t: FileType): number {
  return t === 'dir' ? 0 : t === 'link' ? 1 : t === 'file' ? 2 : 3
}

/** 在线编辑：单文件大小上限（超过提示下载后编辑） */
const EDIT_MAX_MB = 2
const EDIT_MAX_BYTES = EDIT_MAX_MB * 1024 * 1024
/** 单次 SFTP 元操作超时（毫秒） */
const OP_TIMEOUT_MS = 20000

/** 一个传输任务的执行上下文 */
interface TaskCtx {
  task: TransferTask
  /** 取消标记 */
  canceled: boolean
  /** 上次进度推送时间（节流用） */
  lastEmitAt: number
}

/** 待入队的传输描述（递归展开完成后再统一入队，避免中途失败留下半截任务） */
interface TaskSpec {
  serverId: string
  direction: 'upload' | 'download'
  localPath: string
  remotePath: string
  total: number
}

/** 本地临时文件名后缀（下载/编辑先写临时再改名） */
function tempSuffix(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
}

/** 将子项拼到基准目录内，并校验结果没有逃出基准目录（防远端文件名路径穿越） */
function safeJoin(baseDir: string, name: string): string {
  const base = resolve(baseDir)
  const full = resolve(base, name)
  if (full !== base && !full.startsWith(base.endsWith(sep) ? base : base + sep)) {
    throw new Error(`文件路径越界：${name}`)
  }
  return full
}

/**
 * SFTP 服务：
 * - 目录浏览/增删改（SFTP 通道，按服务器缓存，断线自动失效）
 * - 上传/下载引擎：自实现流水线并发读写（128KB 块 × 16 在途），
 *   进度实时（100ms 节流）、可取消、多文件并行受设置里的并发数约束
 */
class SftpService {
  /** serverId -> SFTP 通道缓存（连同所属 Client：重连后是新 Client，旧通道直接作废） */
  private readonly sftpCache = new Map<string, { sftp: SFTPWrapper; client: unknown }>()
  /** 正在建立中的 SFTP 通道（并发 get() 复用一个握手，避免泄漏旧通道） */
  private readonly sftpPending = new Map<string, Promise<SFTPWrapper>>()
  /** 全部传输任务（含排队/进行中/已结束） */
  private readonly tasks = new Map<string, TaskCtx>()
  /** 排队顺序 */
  private readonly order: string[] = []
  /** 正在传输的任务数 */
  private activeCount = 0
  /** 事件推送（ipc 层注入） */
  emit: ((topic: string, payload: unknown) => void) | null = null
  /** 自增任务序号 */
  private seq = 0

  /** 断线清理（由 connectionManager 回调）：关闭底层通道让挂起中的传输立刻报错，并丢弃缓存 */
  invalidate(serverId: string): void {
    const cached = this.sftpCache.get(serverId)
    if (cached) {
      try {
        cached.sftp.end()
      } catch {
        /* 通道可能已随连接关闭 */
      }
    }
    this.sftpCache.delete(serverId)
    this.sftpPending.delete(serverId)
  }

  /** 取该服务器的 SFTP 通道（带缓存；重连后 Client 已更换时重建，避免在死通道上永久挂起） */
  async get(serverId: string): Promise<SFTPWrapper> {
    const client = await connectionManager.ensure(serverId)
    const cached = this.sftpCache.get(serverId)
    if (cached && cached.client === client) return cached.sftp
    const inflight = this.sftpPending.get(serverId)
    if (inflight) {
      const sftp = await inflight
      const again = this.sftpCache.get(serverId)
      if (again && again.client === client) return again.sftp
    }
    const pending = new Promise<SFTPWrapper>((resolve, reject) => {
      client.sftp((err, s) => (err ? reject(err) : resolve(s)))
    })
    this.sftpPending.set(serverId, pending)
    try {
      const sftp = await withTimeout(pending, OP_TIMEOUT_MS, '打开 SFTP 通道超时')
      // 握手期间连接被替换/断开：丢弃本次通道，避免缓存死对象
      if (this.sftpPending.get(serverId) !== pending || connectionManager.tryGetClient(serverId) !== client) {
        try {
          sftp.end()
        } catch {
          /* ignore */
        }
        throw new Error('SFTP 连接已变更，请重试')
      }
      const evict = (): void => {
        const c = this.sftpCache.get(serverId)
        if (c?.sftp === sftp) this.sftpCache.delete(serverId)
      }
      // 必须消费 error 事件，否则 ssh2 派发的非法包错误会变成未捕获异常崩溃主进程
      sftp.on('error', (e: Error) => {
        console.error('SFTP 通道错误', e.message)
        evict()
      })
      sftp.on('close', evict)
      sftp.on('end', evict)
      this.sftpCache.set(serverId, { sftp, client })
      return sftp
    } finally {
      if (this.sftpPending.get(serverId) === pending) this.sftpPending.delete(serverId)
    }
  }

  // ============ 目录操作 ============

  /** 列目录 */
  async list(req: SftpListRequest): Promise<FileEntry[]> {
    const sftp = await this.get(req.serverId)
    return this.listWith(sftp, req.path)
  }

  private async listWith(sftp: SFTPWrapper, path: string): Promise<FileEntry[]> {
    const entries = await withTimeout(
      new Promise<{ filename: string; longname: string; attrs: { size: number; mtime: number; mode: number } }[]>(
        (resolve, reject) => {
          sftp.readdir(path, (err, list) => (err ? reject(err) : resolve(list as never)))
        }
      ),
      OP_TIMEOUT_MS,
      '读取目录超时'
    )
    return entries
      .filter((e) => e.filename !== '.' && e.filename !== '..')
      .map((e) => {
        const typeChar = e.longname?.[0] ?? '-'
        const fileType: FileType =
          typeChar === 'd' ? 'dir' : typeChar === 'l' ? 'link' : typeChar === '-' ? 'file' : 'other'
        return {
          name: e.filename,
          fileType,
          size: e.attrs.size ?? 0,
          mtime: (e.attrs.mtime ?? 0) * 1000,
          permissions: modeToRwx(e.attrs.mode ?? 0),
          symlinkTarget: fileType === 'link' ? e.longname?.split(' -> ')[1] : undefined
        }
      })
      .sort((a, b) => fileRank(a.fileType) - fileRank(b.fileType) || a.name.localeCompare(b.name))
  }

  /** 解析路径（取真实路径，初始进入 home 用） */
  async realpath(req: SftpPathRequest): Promise<string> {
    const sftp = await this.get(req.serverId)
    return withTimeout(
      new Promise<string>((resolve, reject) => {
        sftp.realpath(req.path, (err, abs) => (err ? reject(err) : resolve(abs)))
      }),
      OP_TIMEOUT_MS,
      '解析路径超时'
    )
  }

  /** 新建目录（单层） */
  async mkdir(req: SftpPathRequest): Promise<void> {
    const sftp = await this.get(req.serverId)
    await withTimeout(
      new Promise<void>((resolve, reject) => {
        sftp.mkdir(req.path, (err) => (err ? reject(err) : resolve()))
      }),
      OP_TIMEOUT_MS,
      '创建目录超时'
    )
  }

  /** 删除文件或目录（目录走 rm -rf，快且稳；带超时与错误监听） */
  async delete(req: SftpPathRequest): Promise<void> {
    const client = await connectionManager.ensure(req.serverId)
    // 单引号包裹并转义内部单引号，防止路径注入
    const safe = `'` + req.path.replace(/'/g, `'\\''`) + `'`
    await new Promise<void>((resolve, reject) => {
      let stream: import('ssh2').ClientChannel | null = null
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        try {
          stream?.close()
          stream?.destroy()
        } catch {
          /* ignore */
        }
        reject(new Error('删除超时（30 秒未完成）'))
      }, 30000)
      const finish = (err?: Error): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (err) reject(err)
        else resolve()
      }
      client.exec(`rm -rf -- ${safe}`, (err, channel) => {
        if (err) return finish(err)
        if (settled) {
          try {
            channel.close()
          } catch {
            /* ignore */
          }
          return
        }
        stream = channel
        let errText = ''
        channel.on('error', (e: Error) => finish(e))
        channel.stderr?.on('data', (d: Buffer) => (errText += d.toString('utf8')))
        channel.on('close', (code: number) => {
          // rm 的报错（权限不足/只读文件系统等）在 stderr 上
          if (code === 0) finish()
          else finish(new Error(errText.trim() || `退出码 ${code}`))
        })
      })
    })
  }

  /** 重命名/移动 */
  async rename(req: SftpRenameRequest): Promise<void> {
    const sftp = await this.get(req.serverId)
    await this.renameRemote(sftp, req.oldPath, req.newPath)
  }

  private renameRemote(sftp: SFTPWrapper, oldPath: string, newPath: string): Promise<void> {
    return withTimeout(
      new Promise<void>((resolve, reject) => {
        sftp.rename(oldPath, newPath, (err) => (err ? reject(err) : resolve()))
      }),
      OP_TIMEOUT_MS,
      '重命名超时'
    )
  }

  /**
   * 原子替换式重命名：先尝试 rename（POSIX 服务端会原子覆盖）。
   * 部分 SFTP 服务端（如 Windows / paramiko）rename 不覆盖已存在目标，此时仅确认目标存在后
   * 再 unlink + rename 回退（目标不存在则保留原始错误，避免误删）。
   */
  private async renameOverwrite(sftp: SFTPWrapper, from: string, to: string): Promise<void> {
    try {
      await this.renameRemote(sftp, from, to)
      return
    } catch (err) {
      const exists = await this.statRemote(sftp, to).then(
        () => true,
        () => false
      )
      if (!exists) throw err
      await new Promise<void>((resolve, reject) => {
        sftp.unlink(to, (e) => (e ? reject(e) : resolve()))
      })
      await this.renameRemote(sftp, from, to)
    }
  }

  // ============ 在线编辑 ============

  /** 读整个文件为 UTF-8 文本（在线编辑用；二进制/非 UTF-8/超大文件在这里报错拦截） */
  async readFile(req: SftpReadFileRequest): Promise<SftpReadFileResult> {
    const sftp = await this.get(req.serverId)
    const handle = await this.openRemote(sftp, req.path, 'r')
    try {
      const stat = await this.fstatRemote(sftp, handle)
      if (stat.size > EDIT_MAX_BYTES) {
        throw new Error(`文件超过 ${EDIT_MAX_MB}MB，请下载后编辑`)
      }
      // 分块读全（单次大长度 read 可能被服务端截短，必须循环补齐）
      const buf = Buffer.allocUnsafe(stat.size)
      const CHUNK = 128 * 1024
      let off = 0
      while (off < stat.size) {
        const n = await this.readRemote(sftp, handle, buf, off, Math.min(CHUNK, stat.size - off), off)
        if (n <= 0) break
        off += n
      }
      if (off !== stat.size) throw new Error('文件读取不完整，请重试')
      // 二进制拦截：开头 8KB 出现 \0 基本可断定不是文本
      if (buf.subarray(0, 8192).includes(0)) throw new Error('疑似二进制文件，不支持在线编辑')
      let content: string
      try {
        // 严格解码：GBK 等非 UTF-8 编码直接报错，避免"打开正常、保存乱码"静默毁文件
        content = new TextDecoder('utf-8', { fatal: true }).decode(buf)
      } catch {
        throw new Error('文件不是 UTF-8 文本（可能是 GBK 等编码），请下载后编辑')
      }
      return { content, size: stat.size, mtimeSec: Math.floor(stat.mtime) }
    } finally {
      await this.closeRemote(sftp, handle)
    }
  }

  /** 写回编辑内容（先写临时文件再原子改名；originMtimeSec 冲突检测） */
  async writeFile(req: SftpWriteFileRequest): Promise<SftpWriteFileResult> {
    const buf = Buffer.from(req.content, 'utf8')
    if (buf.length > EDIT_MAX_BYTES) return { ok: false, error: `内容超过 ${EDIT_MAX_MB}MB 上限` }
    const sftp = await this.get(req.serverId)
    const cur = await this.statRemote(sftp, req.path).catch(() => null)
    if (!req.force && cur && Math.floor(cur.mtime) !== req.originMtimeSec) {
      return { ok: false, conflict: true }
    }
    const dir = posix.dirname(req.path)
    const tmpPath = posix.join(dir, `.${posix.basename(req.path)}.yst-tmp-${tempSuffix()}`)
    let handle: Buffer | null = null
    try {
      handle = await this.openRemote(sftp, tmpPath, 'w')
      const CHUNK = 128 * 1024
      let off = 0
      while (off < buf.length) {
        const len = Math.min(CHUNK, buf.length - off)
        await this.writeRemote(sftp, handle, buf, off, len, off)
        off += len
      }
      await this.closeRemote(sftp, handle)
      handle = null
      // 保留原文件权限位（可用时）
      if (cur?.mode !== undefined) {
        try {
          await new Promise<void>((resolve) => sftp.chmod(tmpPath, cur.mode! & 0o7777, () => resolve()))
        } catch {
          /* 权限保留失败不阻断保存 */
        }
      }
      await this.renameOverwrite(sftp, tmpPath, req.path)
      const after = await this.statRemote(sftp, req.path).catch(() => null)
      return { ok: true, mtimeSec: Math.floor(after?.mtime ?? Date.now() / 1000) }
    } catch (e) {
      if (handle) await this.closeRemote(sftp, handle)
      await new Promise<void>((resolve) => sftp.unlink(tmpPath, () => resolve()))
      return { ok: false, error: String(e instanceof Error ? e.message : e) }
    }
  }

  /** 打开远端文件句柄（带超时） */
  private openRemote(sftp: SFTPWrapper, path: string, flags: 'r' | 'w'): Promise<Buffer> {
    return withTimeout(
      new Promise<Buffer>((resolve, reject) => {
        sftp.open(path, flags, (err, h) => (err ? reject(err) : resolve(h)))
      }),
      OP_TIMEOUT_MS,
      '打开远端文件超时'
    )
  }

  private statRemote(
    sftp: SFTPWrapper,
    path: string
  ): Promise<{ size: number; mtime: number; mode?: number; isDirectory: boolean }> {
    return withTimeout(
      new Promise((resolve, reject) => {
        sftp.stat(path, (err, st) => {
          if (err || !st) reject(err ?? new Error('无法获取文件信息'))
          else resolve({ size: st.size ?? 0, mtime: st.mtime ?? 0, mode: st.mode, isDirectory: st.isDirectory() })
        })
      }),
      OP_TIMEOUT_MS,
      '读取文件属性超时'
    )
  }

  /** 句柄属性（size/mtime，带超时） */
  private fstatRemote(sftp: SFTPWrapper, handle: Buffer): Promise<{ size: number; mtime: number }> {
    return withTimeout(
      new Promise((resolve, reject) => {
        sftp.fstat(handle, (err, st) =>
          err ? reject(err) : resolve({ size: st.size ?? 0, mtime: st.mtime ?? 0 })
        )
      }),
      OP_TIMEOUT_MS,
      '读取句柄属性超时'
    )
  }

  private readRemote(sftp: SFTPWrapper, handle: Buffer, buf: Buffer, off: number, len: number, pos: number): Promise<number> {
    return withTimeout(
      new Promise<number>((resolve, reject) => {
        sftp.read(handle, buf, off, len, pos, (err, bytesRead) => (err ? reject(err) : resolve(bytesRead)))
      }),
      OP_TIMEOUT_MS,
      '读取远端文件超时'
    )
  }

  private writeRemote(sftp: SFTPWrapper, handle: Buffer, buf: Buffer, off: number, len: number, pos: number): Promise<void> {
    return withTimeout(
      new Promise<void>((resolve, reject) => {
        sftp.write(handle, buf, off, len, pos, (err) => (err ? reject(err) : resolve()))
      }),
      OP_TIMEOUT_MS,
      '写入远端文件超时'
    )
  }

  /** 关闭句柄（带超时；失败静默：句柄随连接关闭也会释放） */
  private closeRemote(sftp: SFTPWrapper, handle: Buffer): Promise<void> {
    return withTimeout(
      new Promise<void>((resolve) => sftp.close(handle, () => resolve())),
      3000,
      '关闭远端文件超时'
    ).catch(() => undefined)
  }

  // ============ 传输引擎 ============

  /** 新建传输任务：目录自动展开为多个文件任务后入队（展开失败不会留下半截任务） */
  async createTransfers(req: TransferCreateRequest): Promise<void> {
    const sftp = await this.get(req.serverId)
    const specs: TaskSpec[] = []
    if (req.direction === 'upload') {
      const st = statSync(req.localPath)
      if (st.isDirectory()) {
        // 先建顶层远端目录，再递归展开
        const root = posix.join(req.remotePath, basename(req.localPath))
        await this.ensureRemoteDir(sftp, root)
        await this.collectUploadDir(req.serverId, sftp, req.localPath, root, specs)
      } else {
        specs.push({
          serverId: req.serverId,
          direction: 'upload',
          localPath: req.localPath,
          remotePath: posix.join(req.remotePath, basename(req.localPath)),
          total: st.size
        })
      }
    } else {
      const st = await this.statRemote(sftp, req.remotePath)
      if (st.isDirectory) {
        const dirName = sanitizeDownloadName(basename(req.remotePath)) || 'download'
        const localDir = safeJoin(req.localPath, dirName)
        mkdirSync(localDir, { recursive: true })
        await this.collectDownloadDir(req.serverId, sftp, req.remotePath, localDir, specs)
      } else {
        const fileName = sanitizeDownloadName(basename(req.remotePath))
        if (!fileName) throw new Error('远端文件名不合法，无法下载')
        const localPath = this.uniqLocalPath(safeJoin(req.localPath, fileName))
        specs.push({
          serverId: req.serverId,
          direction: 'download',
          localPath,
          remotePath: req.remotePath,
          total: st.size
        })
      }
    }
    for (const spec of specs) {
      this.addTask(spec.serverId, spec.direction, spec.localPath, spec.remotePath, spec.total)
    }
    this.pump()
  }

  /** 递归收集上传目录文件（只收集，不直接入队） */
  private async collectUploadDir(
    serverId: string,
    sftp: SFTPWrapper,
    localDir: string,
    remoteDir: string,
    out: TaskSpec[]
  ): Promise<void> {
    const dirents = await fsp.readdir(localDir, { withFileTypes: true })
    for (const d of dirents) {
      const lp = join(localDir, d.name)
      const rp = posix.join(remoteDir, d.name)
      if (d.isDirectory()) {
        await this.ensureRemoteDir(sftp, rp)
        await this.collectUploadDir(serverId, sftp, lp, rp, out)
      } else if (d.isFile()) {
        out.push({ serverId, direction: 'upload', localPath: lp, remotePath: rp, total: statSync(lp).size })
      }
    }
  }

  /** 递归收集下载目录文件（只收集，不直接入队；跳过非法文件名防路径穿越） */
  private async collectDownloadDir(
    serverId: string,
    sftp: SFTPWrapper,
    remoteDir: string,
    localDir: string,
    out: TaskSpec[]
  ): Promise<void> {
    const entries = await this.listWith(sftp, remoteDir)
    for (const e of entries) {
      const safeName = sanitizeDownloadName(e.name)
      if (!safeName) {
        console.warn('跳过非法远端文件名', e.name)
        continue
      }
      const rp = posix.join(remoteDir, e.name)
      const lp = safeJoin(localDir, safeName)
      if (e.fileType === 'dir') {
        mkdirSync(lp, { recursive: true })
        await this.collectDownloadDir(serverId, sftp, rp, lp, out)
      } else if (e.fileType === 'file' || e.fileType === 'link') {
        let size = e.size
        if (e.fileType === 'link') {
          // 列表里的 size 是符号链接自身的长度；按目标文件大小入队，否则下载出来的是残缺文件
          const target = await this.statRemote(sftp, rp).catch(() => null)
          if (!target) continue // 目标不存在（死链）：跳过
          size = target.size
        }
        out.push({
          serverId,
          direction: 'download',
          localPath: this.uniqLocalPath(lp),
          remotePath: rp,
          total: size
        })
      }
    }
  }

  /** 远端目录不存在则创建（已存在静默跳过） */
  private async ensureRemoteDir(sftp: SFTPWrapper, remotePath: string): Promise<void> {
    const exists = await withTimeout(
      new Promise<boolean>((resolve) => {
        sftp.exists(remotePath, (ok) => resolve(ok))
      }),
      OP_TIMEOUT_MS,
      '检查远端目录超时'
    )
    if (exists) return
    await withTimeout(
      new Promise<void>((resolve, reject) => {
        sftp.mkdir(remotePath, (err) => (err ? reject(err) : resolve()))
      }),
      OP_TIMEOUT_MS,
      '创建远端目录超时'
    )
  }

  /** 本地重名自动加 (1) (2) … */
  private uniqLocalPath(p: string): string {
    if (!existsSync(p)) return p
    const name = basename(p)
    const dir = dirname(p)
    const dot = name.lastIndexOf('.')
    const stem = dot > 0 ? name.slice(0, dot) : name
    const ext = dot > 0 ? name.slice(dot) : ''
    let i = 1
    while (existsSync(join(dir, `${stem}(${i})${ext}`))) i++
    return join(dir, `${stem}(${i})${ext}`)
  }

  /** 新建任务并入队 */
  private addTask(serverId: string, direction: 'upload' | 'download', localPath: string, remotePath: string, total: number): void {
    const id = `t${++this.seq}`
    const task: TransferTask = {
      id,
      serverId,
      direction,
      localPath,
      remotePath,
      fileName: direction === 'upload' ? basename(localPath) : basename(remotePath),
      totalBytes: total,
      transferredBytes: 0,
      status: 'queued'
    }
    this.tasks.set(id, { task, canceled: false, lastEmitAt: 0 })
    this.order.push(id)
    this.emitTask(this.tasks.get(id)!, true)
  }

  /** 按并发上限补位启动（队列暂停时不派发新任务，进行中的继续） */
  private paused = false

  private pump(): void {
    if (this.paused) return
    const limit = Math.max(1, configStore.getAll().settings.transferConcurrency)
    while (this.activeCount < limit && this.order.length > 0) {
      const id = this.order.shift()!
      const ctx = this.tasks.get(id)
      if (!ctx) continue
      if (ctx.canceled || ctx.task.status !== 'queued') continue
      this.activeCount++
      ctx.task.status = 'transferring'
      this.emitTask(ctx, true)
      this.runTask(ctx).finally(() => {
        this.activeCount--
        this.pump()
      })
    }
  }

  /** 暂停/恢复队列派发 */
  setPaused(paused: boolean): void {
    this.paused = paused
    if (!paused) this.pump()
  }

  /** 当前队列是否暂停（面板打开时同步按钮状态用） */
  isPaused(): boolean {
    return this.paused
  }

  /** 执行单个文件传输（取消与失败统一在这里落状态） */
  private async runTask(ctx: TaskCtx): Promise<void> {
    // 传输期间持有连接：关闭最后一个标签页（含文件标签）不再中断传输。
    // 服务器通常已连接，hold 里的 connect 会直接返回，不会额外等待
    const release = await connectionManager.hold(ctx.task.serverId)
    try {
      if (ctx.task.direction === 'upload') {
        await this.uploadFile(ctx)
      } else {
        await this.downloadFile(ctx)
      }
      if (ctx.canceled) {
        ctx.task.status = 'canceled'
        this.emitTask(ctx, true)
      } else {
        ctx.task.status = 'done'
        ctx.task.transferredBytes = ctx.task.totalBytes
        this.emitTask(ctx, true)
      }
    } catch (e) {
      // 取消就是取消，不要显示成"失败"（否则还会触发传输失败通知）
      if (ctx.canceled) {
        ctx.task.status = 'canceled'
      } else {
        ctx.task.status = 'failed'
        ctx.task.error = String(e instanceof Error ? e.message : e)
      }
      this.emitTask(ctx, true)
    } finally {
      release()
    }
  }

  /**
   * 流水线并发上传：16 个工人各持一个在途写，128KB 块。
   * 先校验并打开本地文件再动远端；上传到远端临时文件，全部成功后 rename 覆盖，失败清理临时文件。
   */
  private async uploadFile(ctx: TaskCtx): Promise<void> {
    const { localPath, remotePath } = ctx.task
    const sftp = await this.get(ctx.task.serverId)
    // 先打开本地文件：本地不存在/无权限时直接失败，不触碰远端原文件
    const size = statSync(localPath).size
    const fh = await fsp.open(localPath, 'r')
    const tmpPath = posix.join(posix.dirname(remotePath), `.${posix.basename(remotePath)}.yst-tmp-${tempSuffix()}`)
    let handle: Buffer | null = null
    let renamed = false
    try {
      handle = await new Promise<Buffer>((resolve, reject) => {
        sftp.open(tmpPath, 'w', (err, h) => (err ? reject(err) : resolve(h)))
      })
      const CHUNK = 128 * 1024
      const WORKERS = 16
      let offset = 0
      let acked = 0
      let aborted = false
      const readFull = async (chunk: Buffer, len: number, readAt: number): Promise<void> => {
        let got = 0
        while (got < len) {
          const { bytesRead } = await fh.read(chunk, got, len - got, readAt + got)
          if (bytesRead <= 0) throw new Error('本地文件读取提前结束')
          got += bytesRead
        }
      }
      const worker = async (): Promise<void> => {
        for (;;) {
          if (ctx.canceled || aborted) throw new Error('已取消')
          const readAt = offset
          if (readAt >= size) return
          const len = Math.min(CHUNK, size - readAt)
          offset = readAt + len
          const chunk = Buffer.allocUnsafe(len)
          await readFull(chunk, len, readAt)
          await this.writeRemote(sftp, handle!, chunk, 0, len, readAt)
          acked += len
          ctx.task.transferredBytes = acked
          this.emitTask(ctx, false)
        }
      }
      const workers = Array.from({ length: Math.min(WORKERS, Math.ceil(size / CHUNK) || 1) }, () => worker())
      try {
        await Promise.all(workers)
      } catch (e) {
        aborted = true
        await Promise.allSettled(workers)
        throw e
      }
      await this.closeRemote(sftp, handle)
      handle = null
      await this.renameOverwrite(sftp, tmpPath, remotePath)
      renamed = true
    } finally {
      if (handle) {
        try {
          await this.closeRemote(sftp, handle)
        } catch {
          /* ignore */
        }
      }
      if (!renamed) {
        await new Promise<void>((resolve) => sftp.unlink(tmpPath, () => resolve()))
      }
      await fh.close().catch(() => undefined)
    }
  }

  /** 流水线并发下载：16 个工人各持一个在途读，按偏移回写本地临时文件，完成后 rename */
  private async downloadFile(ctx: TaskCtx): Promise<void> {
    const { localPath, remotePath } = ctx.task
    const sftp = await this.get(ctx.task.serverId)
    const handle = await new Promise<Buffer>((resolve, reject) => {
      sftp.open(remotePath, 'r', (err, h) => (err ? reject(err) : resolve(h)))
    })
    const tmpLocal = `${localPath}.yst-tmp-${tempSuffix()}`
    let fh: Awaited<ReturnType<typeof fsp.open>> | null = null
    try {
      const size = ctx.task.totalBytes
      const CHUNK = 128 * 1024
      const WORKERS = 16
      let offset = 0
      let written = 0
      let aborted = false
      fh = await fsp.open(tmpLocal, 'w')
      const worker = async (): Promise<void> => {
        for (;;) {
          if (ctx.canceled || aborted) throw new Error('已取消')
          const readAt = offset
          if (readAt >= size) return
          const len = Math.min(CHUNK, size - readAt)
          offset = readAt + len
          const chunk = Buffer.allocUnsafe(len)
          let got = 0
          while (got < len) {
            const n = await this.readRemote(sftp, handle, chunk, got, len - got, readAt + got)
            if (n <= 0) break
            got += n
          }
          if (got < len) throw new Error('远端文件内容已变化（提前结束）')
          await fh!.write(chunk, 0, len, readAt)
          written += len
          ctx.task.transferredBytes = written
          this.emitTask(ctx, false)
        }
      }
      const workers = Array.from({ length: Math.min(WORKERS, Math.ceil(size / CHUNK) || 1) }, () => worker())
      try {
        await Promise.all(workers)
      } catch (e) {
        aborted = true
        await Promise.allSettled(workers)
        throw e
      }
      await fh.close()
      fh = null
      await this.closeRemote(sftp, handle)
      // 原子改名到最终本地文件名；目标被占用/不存在时回退清理
      await fsp.rename(tmpLocal, localPath)
    } catch (e) {
      if (fh) await fh.close().catch(() => undefined)
      await this.closeRemote(sftp, handle)
      try {
        unlinkSync(tmpLocal)
      } catch {
        /* 临时文件可能未创建 */
      }
      throw e
    }
  }

  /** 任务快照推送（100ms 节流，状态变化强制推） */
  private emitTask(ctx: TaskCtx, force: boolean): void {
    const now = Date.now()
    if (!force && now - ctx.lastEmitAt < 100) return
    ctx.lastEmitAt = now
    this.emit?.('sftp:progress', { ...ctx.task })
  }

  /** 取消任务 */
  cancel(transferId: string): void {
    const ctx = this.tasks.get(transferId)
    if (!ctx) return
    ctx.canceled = true
    if (ctx.task.status === 'queued') {
      ctx.task.status = 'canceled'
      this.emitTask(ctx, true)
    }
  }

  /** 清理已结束任务（渲染进程点击清空） */
  clearFinished(): void {
    for (const [id, ctx] of this.tasks) {
      if (['done', 'failed', 'canceled'].includes(ctx.task.status)) {
        this.tasks.delete(id)
        const idx = this.order.indexOf(id)
        if (idx >= 0) this.order.splice(idx, 1)
      }
    }
  }

  /** 当前全部任务快照 */
  listTasks(): TransferTask[] {
    return [...this.tasks.values()].map((c) => ({ ...c.task }))
  }
}

export const sftpService = new SftpService()
