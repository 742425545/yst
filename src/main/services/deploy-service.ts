import { spawn, type ChildProcess } from 'child_process'
import { promises as fsp, statSync } from 'fs'
import { basename, join, posix } from 'path'
import { StringDecoder } from 'string_decoder'
import type { Client, ClientChannel, SFTPWrapper } from 'ssh2'
import type {
  ConnStatus,
  DeployProfile,
  DeployRunEvent,
  DeployRunOutcome,
  DeployRunRequest,
  DeployRunResult,
  DeployStep,
  DeployStepOverride,
  IdRequest
} from '@shared/types'
import { LocalOutputDecoder, interpolate, interpolateCommand, shellQuote, type InterpolateVars } from '@shared/deploy-utils'
import { connectionManager } from './connection-manager'
import { sftpService } from './sftp-service'
import { configStore } from '../store/config-store'
import { deployHistory } from '../store/deploy-history'

/** 一次部署运行的上下文 */
interface RunCtx {
  runId: string
  profileId: string
  /** 开始时间戳（历史落盘用） */
  startedAt: number
  /** 本次运行的全部事件（结束后整体持久化为「最近一次运行」） */
  events: DeployRunEvent[]
  /** 取消标记（各检查点生效；进行中的本地命令会立即 kill，远程命令关闭通道） */
  canceled: boolean
  /** 进行中的本地命令进程（取消时 kill） */
  children: Set<ChildProcess>
  /** 进行中的远程执行通道及其归属服务器（取消/断线时关闭，让挂住的命令终止） */
  streams: Map<ClientChannel, string>
  /** 已持有连接的服务器及其释放函数（运行期间最后一个标签页关闭不断连） */
  held: Map<string, () => void>
  /** 上次进度推送时间（100ms 节流用，随运行结束一起回收） */
  lastProgressAt: number
}

/** 秒级休眠（探针轮询间隔用） */
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** 上传产物条目（顶层粒度：一个文件或一个目录） */
interface UploadItem {
  /** 远端路径（文件为完整路径，目录为目录路径） */
  rp: string
  /** 文件/目录名 */
  name: string
}

/**
 * 快速部署服务：按方案步骤顺序执行流水线。
 * - localCmd：本地命令（child_process，shell 模式，流式推送输出）
 * - upload：SFTP 上传到目标服务器（单文件 fastPut / 目录递归），完成后更新 {remoteFile} {fileName} 变量
 * - remoteCmd：远程命令（ssh exec，校验退出码），多目标服务器逐台串行执行
 * - probe：启动探针（轮询远程命令直到退出码 0，间隔/超时可配，超时判失败）
 * 任一步骤失败即中止；进度/日志统一经 'deploy:progress' 事件推送。
 */
class DeployService {
  /** 事件推送（ipc 层注入） */
  emit: ((topic: string, payload: unknown) => void) | null = null
  /** 进行中的运行 */
  private readonly runs = new Map<string, RunCtx>()
  private runSeq = 0

  /** 启动部署（异步执行，立即返回 runId；过程经事件推送） */
  async run(req: DeployRunRequest): Promise<DeployRunResult> {
    const base = configStore.getAll().deployProfiles.find((p) => p.id === req.id)
    if (!base) return { ok: false, error: '部署方案不存在' }
    // 本次运行的临时覆盖：只影响这次执行，不写回方案配置
    const profile = this.applyStepOverrides(base, req.stepOverrides)
    if (!profile.steps.some((s) => s.enabled)) return { ok: false, error: '方案没有可执行的步骤' }
    for (const r of this.runs.values()) {
      if (r.profileId === req.id) return { ok: false, error: '该方案已有正在进行的部署' }
    }
    const runId = `r${++this.runSeq}`
    const ctx: RunCtx = {
      runId,
      profileId: profile.id,
      startedAt: Date.now(),
      events: [],
      canceled: false,
      children: new Set(),
      streams: new Map(),
      held: new Map(),
      lastProgressAt: 0
    }
    this.runs.set(runId, ctx)
    void this.execute(ctx, profile)
      .catch((e) => {
        // execute 内部已兜住步骤错误；到这里说明流水线本身出了意外（如配置写盘失败）
        this.recordLastRun(profile.id, 'failed')
        this.push(ctx, { kind: 'runFail', error: String(e instanceof Error ? e.message : e) })
        this.saveHistory(ctx, 'failed')
      })
      .finally(() => {
        // 释放全部连接持有（若该服务器已无标签页，此时才真正断开）
        for (const release of ctx.held.values()) release()
        this.runs.delete(runId)
      })
    return { ok: true, runId }
  }

  /** 应用本次运行的临时覆盖：返回按 stepOverrides 调整后的方案副本（仅上传步骤生效；不带覆盖时原方案对象直接返回） */
  private applyStepOverrides(profile: DeployProfile, stepOverrides?: DeployStepOverride[]): DeployProfile {
    if (!stepOverrides?.length) return profile
    const ov = new Map(stepOverrides.map((o) => [o.stepId, o]))
    return {
      ...profile,
      steps: profile.steps.map((s) => {
        const o = ov.get(s.id)
        if (!o || s.type !== 'upload') return s
        return { ...s, localPaths: o.localPaths ?? s.localPaths, remotePath: o.remotePath ?? s.remotePath }
      })
    }
  }

  /** 取消进行中的部署 */
  cancel(req: IdRequest): { ok: boolean; error?: string } {
    const ctx = this.runs.get(req.id)
    if (!ctx) return { ok: false, error: '该部署不在进行中' }
    this.cancelCtx(ctx)
    return { ok: true }
  }

  /** 删除方案时取消它在进行的部署（否则流水线失去取消入口，继续在服务器上执行） */
  cancelForProfile(profileId: string): void {
    for (const ctx of [...this.runs.values()]) {
      if (ctx.profileId === profileId) this.cancelCtx(ctx)
    }
  }

  /** 应用退出前取消全部进行中的部署（回收本地子进程/远程通道） */
  cancelAll(): void {
    for (const ctx of [...this.runs.values()]) this.cancelCtx(ctx)
  }

  /** 置取消标记并终止本地进程 / 远程通道 */
  private cancelCtx(ctx: RunCtx): void {
    ctx.canceled = true
    for (const c of ctx.children) this.killTree(c)
    // 挂住的远程命令（如 docker logs -f）也要能停：关闭其执行通道，远端进程随之收到断管退出
    for (const s of ctx.streams.keys()) {
      try {
        s.close()
        s.destroy()
      } catch {
        /* 通道可能已自行关闭 */
      }
    }
  }

  /** 终止本地命令及其子进程树（Windows 下 shell 的子进程不会随 cmd.exe 退出） */
  private killTree(child: ChildProcess): void {
    if (process.platform === 'win32' && child.pid) {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    } else {
      child.kill('SIGKILL')
    }
  }

  /**
   * 连接状态变化（ipc 装配层转发）：
   * 连接断开/重连时立刻关闭该服务器上正在执行的部署通道，并失效 SFTP 缓存，
   * 让挂起中的远程命令与上传立即失败报错，而不是在死连接上无限等待。
   */
  onConnStatus(serverId: string, status: ConnStatus): void {
    if (status === 'connected' || status === 'connecting') return
    for (const ctx of this.runs.values()) {
      for (const [s, sid] of ctx.streams) {
        if (sid !== serverId) continue
        try {
          s.close()
          s.destroy()
        } catch {
          /* 通道可能已随连接关闭 */
        }
        ctx.streams.delete(s)
      }
    }
    sftpService.invalidate(serverId)
  }

  // ============ 执行流水线 ============

  private async execute(ctx: RunCtx, profile: DeployProfile): Promise<void> {
    const now = new Date()
    const vars: InterpolateVars = {
      date: `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`,
      time: `${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}${String(now.getSeconds()).padStart(2, '0')}`
    }
    const t0 = ctx.startedAt
    const enabled = profile.steps.filter((s) => s.enabled)
    this.push(ctx, { kind: 'runStart', totalSteps: enabled.length, profileName: profile.name })
    /** 本次运行已上传的产物清单（上传步骤按序追加，供远程命令占位符逐条展开） */
    const uploadItems: UploadItem[] = []
    /** 结束原因：成功/失败/取消都会记入方案的「最后部署」 */
    let outcome: DeployRunOutcome = 'done'
    /** 失败时的步骤序号与原因 */
    let failedAt = -1
    let failedMsg = ''
    for (let i = 0; i < profile.steps.length; i++) {
      const step = profile.steps[i]
      if (!step.enabled) continue
      if (ctx.canceled) {
        outcome = 'canceled'
        break
      }
      try {
        if (step.type === 'localCmd') await this.runLocalStep(ctx, profile, i, step)
        else if (step.type === 'upload') await this.runUploadStep(ctx, profile, i, step, uploadItems)
        else if (step.type === 'probe') await this.runProbeStep(ctx, profile, i, step, vars)
        else await this.runRemoteStep(ctx, profile, i, step, vars, uploadItems)
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        if (ctx.canceled) {
          outcome = 'canceled'
          break
        }
        outcome = 'failed'
        failedAt = i
        failedMsg = msg
        this.push(ctx, { kind: 'stepFail', stepIndex: i, error: msg })
        break
      }
    }
    // 先落盘「最后部署时间与结果」，再推送结束事件（渲染层收到结束事件会重新拉取配置）
    this.recordLastRun(profile.id, outcome)
    if (outcome === 'done') this.push(ctx, { kind: 'runDone', durationMs: Date.now() - t0 })
    else if (outcome === 'canceled') this.pushCancel(ctx)
    else this.push(ctx, { kind: 'runFail', stepIndex: failedAt, error: failedMsg })
    // 本次运行的事件流持久化为该方案「最近一次运行」，重启后仍可回放
    this.saveHistory(ctx, outcome)
  }

  /** 把本次运行写入部署历史（每方案只留最近一次；方案已被删除则不再写回） */
  private saveHistory(ctx: RunCtx, status: DeployRunOutcome): void {
    if (!configStore.getAll().deployProfiles.some((p) => p.id === ctx.profileId)) return
    deployHistory.save({ runId: ctx.runId, profileId: ctx.profileId, status, startedAt: ctx.startedAt, events: ctx.events })
  }

  /** 记录「最后部署时间与结果」（成功/失败/取消都记，左栏据此显示上次部署情况） */
  private recordLastRun(profileId: string, result: DeployRunOutcome): void {
    configStore.mutate((data) => {
      const p = data.deployProfiles.find((x) => x.id === profileId)
      if (p) {
        p.lastRunAt = Date.now()
        p.lastRunResult = result
      }
    })
  }

  /** 本地命令步骤：shell 模式执行，输出流式推送，非零退出码判失败 */
  private async runLocalStep(ctx: RunCtx, _profile: DeployProfile, stepIndex: number, step: DeployStep): Promise<void> {
    if (!step.command?.trim()) throw new Error('未配置本地命令')
    this.push(ctx, { kind: 'stepStart', stepIndex })
    const t0 = Date.now()
    const outDec = new LocalOutputDecoder()
    const errDec = new LocalOutputDecoder()
    await new Promise<void>((resolve, reject) => {
      const child = spawn(step.command!, {
        shell: true,
        cwd: step.cwd?.trim() ? step.cwd : undefined,
        windowsHide: true,
        env: process.env
      })
      ctx.children.add(child)
      child.stdout?.on('data', (d: Buffer) => {
        const text = outDec.feed(d)
        if (text) this.pushLog(ctx, stepIndex, text, 'stdout')
      })
      child.stderr?.on('data', (d: Buffer) => {
        const text = errDec.feed(d)
        if (text) this.pushLog(ctx, stepIndex, text, 'stderr')
      })
      child.on('error', (err) => {
        ctx.children.delete(child)
        reject(new Error(`本地命令启动失败：${err.message}`))
      })
      child.on('close', (code) => {
        ctx.children.delete(child)
        const restOut = outDec.end()
        if (restOut) this.pushLog(ctx, stepIndex, restOut, 'stdout')
        const restErr = errDec.end()
        if (restErr) this.pushLog(ctx, stepIndex, restErr, 'stderr')
        if (ctx.canceled) return reject(new Error('已取消'))
        if (code === 0) return resolve()
        reject(new Error(`本地命令退出码 ${code}`))
      })
    })
    this.push(ctx, { kind: 'stepDone', stepIndex, durationMs: Date.now() - t0 })
  }

  /** 上传步骤：远端先 mkdir -p，多条本地路径（文件/目录）逐条展开后逐文件上传；产物记入 uploadItems */
  private async runUploadStep(
    ctx: RunCtx,
    profile: DeployProfile,
    stepIndex: number,
    step: DeployStep,
    uploadItems: UploadItem[]
  ): Promise<void> {
    const paths = (step.localPaths ?? []).map((p) => p.trim()).filter(Boolean)
    if (!paths.length) throw new Error('未配置本地文件/目录')
    if (!step.remotePath?.trim()) throw new Error('未配置远端目标目录')
    const serverId = step.serverIds?.[0] || profile.serverId
    const host = this.hostName(serverId)
    this.push(ctx, { kind: 'stepStart', stepIndex, host })
    const t0 = Date.now()
    // 先确保远端目录存在
    await this.execCommand(ctx, serverId, `mkdir -p -- ${shellQuote(step.remotePath)}`)
    // 展开全部路径为文件清单（目录递归展开并保持相对结构，落点为 remotePath/<目录名>/…）
    const entries: { lp: string; rp: string; size: number }[] = []
    for (const p of paths) {
      const st = statSync(p)
      if (st.isDirectory()) {
        const root = posix.join(step.remotePath, basename(p))
        await this.execCommand(ctx, serverId, `mkdir -p -- ${shellQuote(root)}`)
        for (const f of await this.collectFiles(p)) {
          entries.push({ lp: f.localPath, rp: posix.join(root, f.relPath), size: f.size })
        }
      } else {
        entries.push({ lp: p, rp: posix.join(step.remotePath, basename(p)), size: st.size })
      }
    }
    // 并行上传：4 路并发传多个文件（单文件内 fastPut 仍并行分块），进度按文件汇总
    const CONCURRENCY = 4
    const totalBytes = entries.reduce((n, e) => n + e.size, 0)
    const fileDone = entries.map(() => 0)
    let doneBytes = 0
    let aborted = false
    const report = (i: number, n: number, force = false): void => {
      if (aborted || ctx.canceled) return
      // 增量维护总完成字节，避免每个进度回调都 O(文件数) reduce
      doneBytes += n - fileDone[i]
      fileDone[i] = n
      this.pushProgress(ctx, stepIndex, host, doneBytes, totalBytes, force)
    }
    let next = 0
    const worker = async (): Promise<void> => {
      for (;;) {
        if (ctx.canceled || aborted) throw new Error('已取消')
        const i = next++
        if (i >= entries.length) return
        const e = entries[i]
        await this.fastPut(ctx, serverId, e.lp, e.rp, (n) => report(i, n))
        report(i, e.size, true)
      }
    }
    const workers = Array.from({ length: Math.max(1, Math.min(CONCURRENCY, entries.length)) }, () => worker())
    try {
      await Promise.all(workers)
    } catch (e) {
      // 一个 worker 失败后通知其余 worker 停止，并等所有 in-flight fastPut 结束后再抛错，
      // 避免步骤已标记失败/释放连接后仍有后台上传继续写远端
      aborted = true
      await Promise.allSettled(workers)
      throw e
    }
    if (ctx.canceled) throw new Error('已取消')
    // 记录上传产物（顶层粒度：每个文件/目录一条），供后续远程命令的 {remoteFile}/{fileName} 逐条展开
    for (const p of paths) uploadItems.push({ rp: posix.join(step.remotePath, basename(p)), name: basename(p) })
    this.push(ctx, { kind: 'stepDone', stepIndex, durationMs: Date.now() - t0, host })
  }

  /** 远程命令步骤：逐台串行执行并校验退出码；命令含 {remoteFile}/{fileName} 时按上传产物逐条展开（多文件=命令执行多次）。
   *  目标为服务器 ID 直连执行；为手填主机名（跳板机场景的内网机）时经方案主服务器 ssh 中转执行 */
  private async runRemoteStep(
    ctx: RunCtx,
    profile: DeployProfile,
    stepIndex: number,
    step: DeployStep,
    vars: InterpolateVars,
    uploadItems: UploadItem[]
  ): Promise<void> {
    if (!step.remoteCommand?.trim()) throw new Error('未配置远程命令')
    const tpl = step.remoteCommand
    const targets = step.serverIds?.length ? step.serverIds : [profile.serverId]
    const usesUpload = tpl.includes('{remoteFile}') || tpl.includes('{fileName}')
    if (usesUpload && !uploadItems.length) {
      throw new Error('远程命令使用了 {remoteFile}/{fileName}，但前面的上传步骤没有产出文件')
    }
    const variants: InterpolateVars[] =
      usesUpload && uploadItems.length ? uploadItems.map((it) => ({ ...vars, remoteFile: it.rp, fileName: it.name })) : [vars]
    const t0 = Date.now()
    for (const target of targets) {
      if (ctx.canceled) throw new Error('已取消')
      const { host, execOn, wrap } = this.resolveTarget(profile, target)
      this.push(ctx, { kind: 'stepStart', stepIndex, host })
      for (const v of variants) {
        if (ctx.canceled) throw new Error('已取消')
        // 上传产物路径/文件名按 shell 上下文安全转义，避免空格/分号等被当成命令语法
        const execCmd = wrap(interpolateCommand(tpl, v, ['remoteFile', 'fileName']))
        this.pushLog(ctx, stepIndex, `$ ${execCmd}`, 'stdout', host)
        await this.execCommand(ctx, execOn, execCmd, (stream, text) => {
          if (text) this.pushLog(ctx, stepIndex, text, stream, host)
        })
      }
    }
    this.push(ctx, { kind: 'stepDone', stepIndex, durationMs: Date.now() - t0, host: this.doneHost(targets) })
  }

  /** 探针步骤：按间隔轮询探测命令，退出码 0 视为服务就绪；多目标逐台探测（每台各自计时），任一台超时即步骤失败 */
  private async runProbeStep(
    ctx: RunCtx,
    profile: DeployProfile,
    stepIndex: number,
    step: DeployStep,
    vars: InterpolateVars
  ): Promise<void> {
    if (!step.remoteCommand?.trim()) throw new Error('未配置探测命令')
    const rawInterval = Number(step.probeIntervalSec)
    const intervalSec = Number.isFinite(rawInterval) ? Math.min(300, Math.max(1, rawInterval)) : 3
    const rawTimeout = Number(step.probeTimeoutSec)
    const timeoutSec = Number.isFinite(rawTimeout) ? Math.max(0, rawTimeout) : 120
    const targets = step.serverIds?.length ? step.serverIds : [profile.serverId]
    const cmd = interpolate(step.remoteCommand, vars)
    const t0 = Date.now()
    for (const target of targets) {
      if (ctx.canceled) throw new Error('已取消')
      const { host, execOn, wrap } = this.resolveTarget(profile, target)
      const execCmd = wrap(cmd)
      const tTarget = Date.now()
      const deadline = timeoutSec > 0 ? tTarget + timeoutSec * 1000 : 0
      this.push(ctx, { kind: 'stepStart', stepIndex, host })
      let attempt = 0
      for (;;) {
        if (ctx.canceled) throw new Error('已取消')
        if (deadline && Date.now() >= deadline) {
          throw new Error(`${host} 在 ${timeoutSec}s 内未就绪（已尝试 ${attempt} 次）`)
        }
        attempt++
        let out = ''
        let errTail = ''
        const remaining = deadline ? deadline - Date.now() : undefined
        try {
          // 单次探测也受总超时约束：探测命令自身挂住时不能在 execCommand 上无限等待
          await this.execCommand(
            ctx,
            execOn,
            execCmd,
            (stream, text) => {
              if (!text) return
              if (stream === 'stdout') out += text
              else errTail = text.trim().split('\n').pop() ?? ''
            },
            remaining
          )
          // 命中：探测通过，展示命中输出（如 grep 到的启动日志行）
          this.pushLog(ctx, stepIndex, `✓ 探测通过（第 ${attempt} 次尝试）`, 'stdout', host)
          if (out.trim()) this.pushLog(ctx, stepIndex, out.trim(), 'stdout', host)
          break
        } catch (e) {
          if (ctx.canceled) throw new Error('已取消')
          if (deadline && Date.now() >= deadline) {
            // 超时信息带上最后一次失败输出，便于排查
            throw new Error(`${host} 在 ${timeoutSec}s 内未就绪（已尝试 ${attempt} 次${errTail ? `，最后输出：${errTail}` : ''}）`)
          }
          // 未通过不逐条刷日志：推 probeRetry 事件，渲染层合并为一条等待行就地更新（避免刷屏）
          this.push(ctx, { kind: 'probeRetry', stepIndex, host, attempt, elapsedMs: Date.now() - tTarget })
          if (deadline && Date.now() >= deadline) {
            throw new Error(`${host} 在 ${timeoutSec}s 内未就绪（已尝试 ${attempt} 次${errTail ? `，最后输出：${errTail}` : ''}）`)
          }
          void e
        }
        const waitMs = intervalSec * 1000
        const remainingWait = deadline ? Math.max(0, deadline - Date.now()) : waitMs
        await this.waitRetry(ctx, Math.min(waitMs, remainingWait))
      }
    }
    this.push(ctx, { kind: 'stepDone', stepIndex, durationMs: Date.now() - t0, host: this.doneHost(targets) })
  }

  /** 解析执行目标：已知服务器直连；手填主机名（跳板机场景的内网机）经方案主服务器 ssh 中转执行 */
  private resolveTarget(
    profile: DeployProfile,
    target: string
  ): { host: string; execOn: string; wrap: (cmd: string) => string } {
    if (!target || typeof target !== 'string' || !target.trim()) throw new Error('未选择执行目标服务器')
    const viaJump = !configStore.getAll().servers.some((s) => s.id === target)
    if (viaJump) {
      // 手填主机名严格校验，防止以 "-" 开头被 ssh 当选项解析（ProxyCommand 等本地命令注入）
      if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(target)) {
        throw new Error(`目标主机格式不合法：${target}`)
      }
      if (!profile.serverId || !configStore.getAll().servers.some((s) => s.id === profile.serverId)) {
        throw new Error('方案未选择可用的主服务器，无法通过跳板中转执行')
      }
    }
    return {
      host: viaJump ? target : this.hostName(target),
      execOn: viaJump ? profile.serverId : target,
      // BatchMode 避免密码交互卡死（需跳板机到内网机已配免密）；-- 终止 ssh 选项解析
      wrap: (cmd) =>
        viaJump
          ? `ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -- ${shellQuote(target)} ${shellQuote(cmd)}`
          : cmd
    }
  }

  /** 多目标步骤完成时的 host 汇总文案 */
  private doneHost(targets: string[]): string {
    return targets.length > 1 ? `${targets.length} 台` : this.hostName(targets[0])
  }

  /** 探针重试间隔等待（250ms 粒度响应取消标记） */
  private async waitRetry(ctx: RunCtx, ms: number): Promise<void> {
    for (let w = 0; w < ms; w += 250) {
      if (ctx.canceled) throw new Error('已取消')
      await sleep(Math.min(250, ms - w))
    }
  }

  // ============ 底层原语 ============

  /** ssh exec 执行一条命令（校验退出码；stdout/stderr 经 onChunk 流式回调；通道登记进 ctx 供取消时关闭） */
  private async execCommand(
    ctx: RunCtx,
    serverId: string,
    cmd: string,
    onChunk?: (stream: 'stdout' | 'stderr', text: string) => void,
    timeoutMs?: number
  ): Promise<void> {
    const client: Client = await this.ensureHeld(ctx, serverId)
    if (ctx.canceled) throw new Error('已取消')
    await new Promise<void>((resolve, reject) => {
      let settled = false
      let stream: ClientChannel | null = null
      const timer =
        timeoutMs && timeoutMs > 0
          ? setTimeout(() => {
              if (settled) return
              settled = true
              try {
                stream?.close()
                stream?.destroy()
              } catch {
                /* ignore */
              }
              reject(new Error('命令执行超时'))
            }, timeoutMs)
          : null
      const finish = (err?: Error): void => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        if (err) reject(err)
        else resolve()
      }
      client.exec(cmd, (err, s) => {
        if (err) return finish(err)
        if (settled) {
          try {
            s.close()
          } catch {
            /* ignore */
          }
          return
        }
        stream = s
        ctx.streams.set(s, serverId)
        let errText = ''
        // 跨 chunk 解码：多字节中文在数据块边界被切断时按块解码会乱码
        const decOut = new StringDecoder('utf8')
        const decErr = new StringDecoder('utf8')
        s.on('error', (e: Error) => finish(e))
        s.on('data', (d: Buffer) => onChunk?.('stdout', decOut.write(d)))
        s.stderr?.on('data', (d: Buffer) => {
          const t = decErr.write(d)
          errText += t
          onChunk?.('stderr', t)
        })
        s.on('close', (code: number | null, signal?: string) => {
          ctx.streams.delete(s)
          if (ctx.canceled) return finish(new Error('已取消'))
          if (code === 0) return finish()
          // 退出码缺失 = 通道异常关闭（连接断开/断线清场），给人话而不是"退出码 undefined"
          if (code == null && signal) return finish(new Error(`命令被信号 ${signal} 终止（如 OOM 或超时被 kill）`))
          if (code == null) {
            return finish(new Error('连接已断开，命令未能完成（网络恢复后可重新部署）'))
          }
          finish(new Error(errText.trim() || `命令退出码 ${code}`))
        })
      })
    })
  }

  /** 取连接并按服务器登记持有（部署期间最后一个标签页关闭不中断部署） */
  private async ensureHeld(ctx: RunCtx, serverId: string): Promise<Client> {
    if (ctx.canceled) throw new Error('已取消')
    const client = await connectionManager.ensure(serverId)
    if (ctx.canceled) throw new Error('已取消')
    if (!ctx.held.has(serverId)) {
      const release = await connectionManager.hold(serverId)
      if (ctx.canceled) {
        release()
        throw new Error('已取消')
      }
      ctx.held.set(serverId, release)
    }
    return client
  }

  /** fastPut 上传单文件（ssh2 并行传输）；fastPut 无逐块取消能力，取消在文件间检查点生效 */
  private async fastPut(
    ctx: RunCtx,
    serverId: string,
    localPath: string,
    remotePath: string,
    onProgress: (transferred: number) => void
  ): Promise<void> {
    if (ctx.canceled) throw new Error('已取消')
    const sftp: SFTPWrapper = await sftpService.get(serverId)
    await this.ensureHeld(ctx, serverId)
    if (ctx.canceled) throw new Error('已取消')
    await new Promise<void>((resolve, reject) => {
      sftp.fastPut(
        localPath,
        remotePath,
        {
          concurrency: 16,
          step: (transferred: number) => onProgress(transferred)
        },
        (err) => (err ? reject(err) : resolve())
      )
    })
  }

  /** 递归收集目录下全部文件（相对路径 + 大小） */
  private async collectFiles(localDir: string): Promise<{ localPath: string; relPath: string; size: number }[]> {
    const out: { localPath: string; relPath: string; size: number }[] = []
    const walk = async (dir: string, rel: string): Promise<void> => {
      const dirents = await fsp.readdir(dir, { withFileTypes: true })
      for (const d of dirents) {
        const lp = join(dir, d.name)
        const rp = rel ? `${rel}/${d.name}` : d.name
        if (d.isDirectory()) await walk(lp, rp)
        else if (d.isFile()) out.push({ localPath: lp, relPath: rp, size: statSync(lp).size })
      }
    }
    await walk(localDir, '')
    return out
  }

  // ============ 事件推送 ============

  private hostName(serverId: string): string {
    return connectionManager.getServerConfig(serverId)?.name ?? serverId
  }

  private push(ctx: RunCtx, e: Omit<DeployRunEvent, 'runId' | 'profileId'>): void {
    const full = { runId: ctx.runId, profileId: ctx.profileId, ...e } satisfies DeployRunEvent
    ctx.events.push(full)
    // 运行期间事件无限累积会拖垮主进程内存与历史落盘；超过 4000 条时一次性裁掉最旧的日志事件
    if (ctx.events.length > 4000) {
      const logIdx = ctx.events
        .map((ev, i) => (ev.kind === 'stepLog' ? i : -1))
        .filter((i) => i >= 0)
      if (logIdx.length > 2000) {
        const drop = new Set(logIdx.slice(0, logIdx.length - 2000))
        ctx.events = ctx.events.filter((_, i) => !drop.has(i))
      }
    }
    this.emit?.('deploy:progress', full)
  }

  private pushLog(
    ctx: RunCtx,
    stepIndex: number,
    text: string,
    stream: 'stdout' | 'stderr',
    host?: string
  ): void {
    this.push(ctx, { kind: 'stepLog', stepIndex, text, stream, host })
  }

  private pushProgress(
    ctx: RunCtx,
    stepIndex: number,
    host: string,
    transferredBytes: number,
    totalBytes: number,
    force = false
  ): void {
    const now = Date.now()
    if (!force && now - ctx.lastProgressAt < 100) return
    ctx.lastProgressAt = now
    this.push(ctx, { kind: 'uploadProgress', stepIndex, host, transferredBytes, totalBytes })
  }

  private pushCancel(ctx: RunCtx): void {
    this.push(ctx, { kind: 'runCancel' })
  }
}

export const deployService = new DeployService()
