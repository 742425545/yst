import { promises as fsp, statSync, existsSync, mkdirSync } from 'fs'
import { basename, dirname, join, posix } from 'path'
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
import { connectionManager } from './connection-manager'
import { configStore } from '../store/config-store'
import { modeToRwx } from './fs-utils'

/** 目录排最前，其余按 类型序 + 文件名 排（比较器两个方向必须一致，否则顺序不稳定） */
function fileRank(t: FileType): number {
  return t === 'dir' ? 0 : t === 'link' ? 1 : t === 'file' ? 2 : 3
}

/** 在线编辑：单文件大小上限（超过提示下载后编辑） */
const EDIT_MAX_MB = 2
const EDIT_MAX_BYTES = EDIT_MAX_MB * 1024 * 1024

/** 一个传输任务的执行上下文 */
interface TaskCtx {
  task: TransferTask
  /** 取消标记 */
  canceled: boolean
  /** 上次进度推送时间（节流用） */
  lastEmitAt: number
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
  }

  /** 取该服务器的 SFTP 通道（带缓存；重连后 Client 已更换时重建，避免在死通道上永久挂起） */
  async get(serverId: string): Promise<SFTPWrapper> {
    const client = await connectionManager.ensure(serverId)
    const cached = this.sftpCache.get(serverId)
    if (cached && cached.client === client) return cached.sftp
    const sftp = await new Promise<SFTPWrapper>((resolve, reject) => {
      client.sftp((err, s) => (err ? reject(err) : resolve(s)))
    })
    this.sftpCache.set(serverId, { sftp, client })
    return sftp
  }

  // ============ 目录操作 ============

  /** 列目录 */
  async list(req: SftpListRequest): Promise<FileEntry[]> {
    const sftp = await this.get(req.serverId)
    const entries = await new Promise<{ filename: string; longname: string; attrs: { size: number; mtime: number; mode: number } }[]>(
      (resolve, reject) => {
        sftp.readdir(req.path, (err, list) => (err ? reject(err) : resolve(list as never)))
      }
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
    return new Promise<string>((resolve, reject) => {
      sftp.realpath(req.path, (err, abs) => (err ? reject(err) : resolve(abs)))
    })
  }

  /** 新建目录（单层） */
  async mkdir(req: SftpPathRequest): Promise<void> {
    const sftp = await this.get(req.serverId)
    await new Promise<void>((resolve, reject) => {
      sftp.mkdir(req.path, (err) => (err ? reject(err) : resolve()))
    })
  }

  /** 删除文件或目录（目录走 rm -rf，快且稳） */
  async delete(req: SftpPathRequest): Promise<void> {
    const client = await connectionManager.ensure(req.serverId)
    // 单引号包裹并转义内部单引号，防止路径注入
    const safe = `'` + req.path.replace(/'/g, `'\\''`) + `'`
    await new Promise<void>((resolve, reject) => {
      client.exec(`rm -rf -- ${safe}`, (err, stream) => {
        if (err) return reject(err)
        let errText = ''
        // rm 的报错（权限不足/只读文件系统等）在 stderr 上
        stream.stderr?.on('data', (d: Buffer) => (errText += d.toString('utf8')))
        stream.on('close', (code: number) => (code === 0 ? resolve() : reject(new Error(errText.trim() || `退出码 ${code}`))))
      })
    })
  }

  /** 重命名/移动 */
  async rename(req: SftpRenameRequest): Promise<void> {
    const sftp = await this.get(req.serverId)
    await new Promise<void>((resolve, reject) => {
      sftp.rename(req.oldPath, req.newPath, (err) => (err ? reject(err) : resolve()))
    })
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
        const n = await new Promise<number>((resolve, reject) => {
          sftp.read(handle, buf, off, Math.min(CHUNK, stat.size - off), off, (err, bytesRead) =>
            err ? reject(err) : resolve(bytesRead)
          )
        })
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

  /** 写回编辑内容（originMtimeSec 冲突检测：读取后被他人改过则返回 conflict 交用户决定） */
  async writeFile(req: SftpWriteFileRequest): Promise<SftpWriteFileResult> {
    const buf = Buffer.from(req.content, 'utf8')
    if (buf.length > EDIT_MAX_BYTES) return { ok: false, error: `内容超过 ${EDIT_MAX_MB}MB 上限` }
    const sftp = await this.get(req.serverId)
    if (!req.force) {
      const cur = await new Promise<{ size: number; mtime: number } | null>((resolve) => {
        sftp.stat(req.path, (err, st) => (err || !st ? resolve(null) : resolve({ size: st.size, mtime: st.mtime })))
      })
      if (cur && Math.floor(cur.mtime) !== req.originMtimeSec) {
        return { ok: false, conflict: true }
      }
    }
    // open 'w' 截断写：新内容比旧文件短时不会残留旧尾巴
    const handle = await this.openRemote(sftp, req.path, 'w')
    try {
      const CHUNK = 128 * 1024
      let off = 0
      while (off < buf.length) {
        const len = Math.min(CHUNK, buf.length - off)
        await new Promise<void>((resolve, reject) => {
          sftp.write(handle, buf, off, len, off, (err) => (err ? reject(err) : resolve()))
        })
        off += len
      }
      const st = await this.fstatRemote(sftp, handle)
      return { ok: true, mtimeSec: Math.floor(st.mtime) }
    } catch (e) {
      return { ok: false, error: String(e instanceof Error ? e.message : e) }
    } finally {
      await this.closeRemote(sftp, handle)
    }
  }

  /** 打开远端文件句柄 */
  private openRemote(sftp: SFTPWrapper, path: string, flags: 'r' | 'w'): Promise<Buffer> {
    return new Promise<Buffer>((resolve, reject) => {
      sftp.open(path, flags, (err, h) => (err ? reject(err) : resolve(h)))
    })
  }

  /** 句柄属性（size/mtime） */
  private fstatRemote(sftp: SFTPWrapper, handle: Buffer): Promise<{ size: number; mtime: number }> {
    return new Promise((resolve, reject) => {
      sftp.fstat(handle, (err, st) =>
        err ? reject(err) : resolve({ size: st.size ?? 0, mtime: st.mtime ?? 0 })
      )
    })
  }

  /** 关闭句柄（失败静默：句柄随连接关闭也会释放） */
  private closeRemote(sftp: SFTPWrapper, handle: Buffer): Promise<void> {
    return new Promise((resolve) => sftp.close(handle, () => resolve()))
  }

  // ============ 传输引擎 ============

  /** 新建传输任务：目录自动展开为多个文件任务后入队 */
  async createTransfers(req: TransferCreateRequest): Promise<void> {
    const sftp = await this.get(req.serverId)
    if (req.direction === 'upload') {
      const st = statSync(req.localPath)
      if (st.isDirectory()) {
        // 先建顶层远端目录，再递归展开
        await this.ensureRemoteDir(sftp, posix.join(req.remotePath, basename(req.localPath)))
        await this.expandUploadDir(req.serverId, req.localPath, posix.join(req.remotePath, basename(req.localPath)))
      } else {
        this.addTask(req.serverId, 'upload', req.localPath, posix.join(req.remotePath, basename(req.localPath)), st.size)
      }
    } else {
      // 下载：判断远端是否目录
      const st = await new Promise<{ isDir: boolean; size: number }>((resolve, reject) => {
        sftp.stat(req.remotePath, (err, stats) =>
          err ? reject(err) : resolve({ isDir: stats.isDirectory(), size: stats.size })
        )
      })
      if (st.isDir) {
        const localDir = join(req.localPath, basename(req.remotePath))
        mkdirSync(localDir, { recursive: true })
        await this.expandDownloadDir(req.serverId, req.remotePath, localDir)
      } else {
        this.addTask(req.serverId, 'download', this.uniqLocalPath(join(req.localPath, basename(req.remotePath))), req.remotePath, st.size)
      }
    }
    this.pump()
  }

  /** 递归上传目录：逐层建远端目录后把文件入队 */
  private async expandUploadDir(serverId: string, localDir: string, remoteDir: string): Promise<void> {
    const sftp = await this.get(serverId)
    const dirents = await fsp.readdir(localDir, { withFileTypes: true })
    for (const d of dirents) {
      const lp = join(localDir, d.name)
      const rp = posix.join(remoteDir, d.name)
      if (d.isDirectory()) {
        await this.ensureRemoteDir(sftp, rp)
        await this.expandUploadDir(serverId, lp, rp)
      } else if (d.isFile()) {
        this.addTask(serverId, 'upload', lp, rp, statSync(lp).size)
      }
    }
  }

  /** 递归下载目录：逐层建本地目录后把文件入队 */
  private async expandDownloadDir(serverId: string, remoteDir: string, localDir: string): Promise<void> {
    const sftp = await this.get(serverId)
    const entries = await this.list({ serverId, path: remoteDir })
    for (const e of entries) {
      const rp = posix.join(remoteDir, e.name)
      const lp = join(localDir, e.name)
      if (e.fileType === 'dir') {
        mkdirSync(lp, { recursive: true })
        await this.expandDownloadDir(serverId, rp, lp)
      } else if (e.fileType === 'file' || e.fileType === 'link') {
        let size = e.size
        if (e.fileType === 'link') {
          // 列表里的 size 是符号链接自身的长度；按目标文件大小入队，否则下载出来的是残缺文件
          size = await new Promise<number>((resolve) => {
            sftp.stat(rp, (err, st) => resolve(err ? -1 : (st.size ?? -1)))
          })
          if (size < 0) continue // 目标不存在（死链）：跳过
        }
        this.addTask(serverId, 'download', this.uniqLocalPath(lp), rp, size)
      }
    }
  }

  /** 远端目录不存在则创建（已存在静默跳过） */
  private async ensureRemoteDir(sftp: SFTPWrapper, remotePath: string): Promise<void> {
    const exists = await new Promise<boolean>((resolve) => {
      sftp.exists(remotePath, (ok) => resolve(ok))
    })
    if (exists) return
    await new Promise<void>((resolve, reject) => {
      sftp.mkdir(remotePath, (err) => (err ? reject(err) : resolve()))
    })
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
      if (!ctx.canceled) {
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

  /** 流水线并发上传：16 个工人各持一个在途写，128KB 块 */
  private async uploadFile(ctx: TaskCtx): Promise<void> {
    const { localPath, remotePath } = ctx.task
    const sftp = await this.get(ctx.task.serverId)
    const handle = await new Promise<Buffer>((resolve, reject) => {
      sftp.open(remotePath, 'w', (err, h) => (err ? reject(err) : resolve(h)))
    })
    const closeHandle = (): Promise<void> => new Promise((resolve) => sftp.close(handle, () => resolve()))
    try {
      const size = statSync(localPath).size
      const CHUNK = 128 * 1024
      const WORKERS = 16
      let offset = 0
      let acked = 0
      const fh = await fsp.open(localPath, 'r')
      try {
        /** 工人循环：原子取号 → 读本地 → 远端写（等确认）→ 累计进度 */
        const worker = async (): Promise<void> => {
          for (;;) {
            if (ctx.canceled) throw new Error('已取消')
            const readAt = offset
            if (readAt >= size) return
            const len = Math.min(CHUNK, size - readAt)
            offset = readAt + len
            const chunk = Buffer.allocUnsafe(len)
            const { bytesRead } = await fh.read(chunk, 0, len, readAt)
            await new Promise<void>((resolve2, reject2) => {
              sftp.write(handle, chunk, 0, bytesRead, readAt, (err) => (err ? reject2(err) : resolve2()))
            })
            acked += bytesRead
            ctx.task.transferredBytes = acked
            this.emitTask(ctx, false)
          }
        }
        await Promise.all(Array.from({ length: Math.min(WORKERS, Math.ceil(size / CHUNK) || 1) }, () => worker()))
      } finally {
        await fh.close().catch(() => undefined)
      }
      await closeHandle()
    } catch (e) {
      void closeHandle()
      throw e
    }
  }

  /** 流水线并发下载：16 个工人各持一个在途读，按偏移回写本地文件 */
  private async downloadFile(ctx: TaskCtx): Promise<void> {
    const { localPath, remotePath } = ctx.task
    const sftp = await this.get(ctx.task.serverId)
    const handle = await new Promise<Buffer>((resolve, reject) => {
      sftp.open(remotePath, 'r', (err, h) => (err ? reject(err) : resolve(h)))
    })
    const closeHandle = (): Promise<void> => new Promise((resolve) => sftp.close(handle, () => resolve()))
    try {
      const size = ctx.task.totalBytes
      const CHUNK = 128 * 1024
      const WORKERS = 16
      let offset = 0
      let written = 0
      const fh = await fsp.open(localPath, 'w')
      try {
        /** 工人循环：原子取号 → 远端读 → 本地按偏移写 → 累计进度 */
        const worker = async (): Promise<void> => {
          for (;;) {
            if (ctx.canceled) throw new Error('已取消')
            const readAt = offset
            if (readAt >= size) return
            const len = Math.min(CHUNK, size - readAt)
            offset = readAt + len
            const chunk = Buffer.allocUnsafe(len)
            await new Promise<void>((resolve2, reject2) => {
              sftp.read(handle, chunk, 0, len, readAt, (err, bytesRead) => {
                if (err) return reject2(err)
                void fh
                  .write(chunk, 0, bytesRead, readAt)
                  .then(() => {
                    written += bytesRead
                    ctx.task.transferredBytes = written
                    this.emitTask(ctx, false)
                    resolve2()
                  })
                  .catch(reject2)
              })
            })
          }
        }
        await Promise.all(Array.from({ length: Math.min(WORKERS, Math.ceil(size / CHUNK) || 1) }, () => worker()))
      } finally {
        await fh.close().catch(() => undefined)
      }
      await closeHandle()
    } catch (e) {
      void closeHandle()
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
