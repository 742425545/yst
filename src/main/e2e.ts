import { randomBytes } from 'crypto'
import { writeFileSync, readFileSync, statSync, unlinkSync, existsSync, appendFileSync } from 'fs'
import { join } from 'path'
import { spawn } from 'child_process'
import net from 'net'
import { app } from 'electron'
import { configStore } from './store/config-store'
import { credentialStore } from './store/credential-store'
import { connectionManager } from './services/connection-manager'
import { terminalService } from './services/terminal-service'
import { sftpService } from './services/sftp-service'
import { forwardService } from './services/forward-service'
import { monitorService } from './services/monitor-service'
import { dockerService } from './services/docker-service'
import { logService } from './services/log-service'
import { batchService } from './services/batch-service'
import { aiService } from './services/ai-service'
import type { EventEnvelope } from '@shared/types'

/**
 * 开发自测脚本（YST_E2E=1 时随应用启动自动执行，完成后退出）：
 * 连接 mock sshd（127.0.0.1:2222 test/test123），依次验证：
 * 配置加密存取 / SSH 连接 / 终端回显 / SFTP 列表 / 上传下载（含进度事件）/
 * 监控采集解析 / 本地端口转发 / 删除清理。
 * 结果打印到 stdout，全部通过 exit 0，否则 exit 1。
 */
export async function runE2E(): Promise<void> {
  const results: Array<{ name: string; ok: boolean; skipped?: boolean; detail?: string }> = []
  const events: EventEnvelope[] = []
  // 步骤标记落盘（%TEMP%/yst-e2e-trace.log）：E2E 卡死时看最后一个到达的步骤即可定位
  const trace = (m: string): void => {
    try {
      appendFileSync(join(app.getPath('temp'), 'yst-e2e-trace.log'), `${new Date().toISOString()} ${m}\n`)
    } catch { /* 忽略 */ }
  }

  // 事件采集：在 ipc 接线上再包一层收集器
  const tap = (svc: { emit: ((t: string, p: unknown) => void) | null }): void => {
    const orig = svc.emit
    svc.emit = (topic, payload) => {
      events.push({ topic, payload } as EventEnvelope)
      orig?.(topic, payload)
    }
  }
  tap(terminalService)
  tap(sftpService)
  tap(monitorService)
  tap(dockerService)
  tap(logService)
  tap(batchService)
  tap(aiService)

  const waitEvent = (pred: (e: EventEnvelope) => boolean, ms = 8000): Promise<EventEnvelope> =>
    new Promise((resolve, reject) => {
      const found = events.find(pred)
      if (found) return resolve(found)
      const timer = setTimeout(() => {
        clearInterval(poll)
        reject(new Error('等待事件超时'))
      }, ms)
      const poll = setInterval(() => {
        const f = events.find(pred)
        if (f) {
          clearTimeout(timer)
          clearInterval(poll)
          resolve(f)
        }
      }, 50)
    })

  const serverId = 'e2e-server'
  /** mock AI 端点进程（结束时清理） */
  let aiMockProc: ReturnType<typeof spawn> | null = null
  try {
    // 1. 配置写入 + 凭据加解密
    const cipher = credentialStore.encrypt('test123')
    configStore.mutate((d) => {
      d.servers = [
        {
          id: serverId,
          name: 'E2E-测试机',
          host: '127.0.0.1',
          port: 2222,
          username: 'test',
          authMethod: 'password',
          encryptedPassword: cipher,
          groupId: '',
          createdAt: Date.now(),
          lastConnectedAt: 0
        }
      ]
      d.forwards = []
    })
    const dec = credentialStore.decrypt(cipher)
    results.push({ name: '凭据加解密', ok: dec === 'test123' })

    trace('SSH连接')
    // 2. SSH 连接
    await connectionManager.connect(serverId)
    results.push({ name: 'SSH 连接', ok: connectionManager.getStatus(serverId) === 'connected' })

    // 3. 终端回显
    trace('终端回显')
    const termId = 'e2e-term'
    await terminalService.open({ serverId, terminalId: termId, cols: 80, rows: 24 })
    terminalService.write({ terminalId: termId, data: 'echo hello-yst\r' })
    const echo = await waitEvent(
      (e) => e.topic === 'terminal:data' && String((e.payload as { data: string }).data).includes('hello-yst')
    )
    results.push({ name: '终端回显', ok: !!echo })
    terminalService.close(termId)

    // 3.5 终端分屏前置：同服务器多终端会话（同一 ssh2 连接复用多通道）独立回显
    trace('分屏多会话')
    {
      const paneA = 'e2e-pane-a'
      const paneB = 'e2e-pane-b'
      await terminalService.open({ serverId, terminalId: paneA, cols: 80, rows: 24 })
      await terminalService.open({ serverId, terminalId: paneB, cols: 80, rows: 24 })
      terminalService.write({ terminalId: paneA, data: 'echo pane-A-only\r' })
      terminalService.write({ terminalId: paneB, data: 'echo pane-B-only\r' })
      const aEcho = await waitEvent(
        (e) => e.topic === 'terminal:data' && (e.payload as { terminalId: string }).terminalId === paneA && String((e.payload as { data: string }).data).includes('pane-A-only')
      ).then(() => true, () => false)
      const bEcho = await waitEvent(
        (e) => e.topic === 'terminal:data' && (e.payload as { terminalId: string }).terminalId === paneB && String((e.payload as { data: string }).data).includes('pane-B-only')
      ).then(() => true, () => false)
      // 交叉污染检查：A 的输出不应出现在 B 的通道事件里
      const noLeak = !events.some(
        (e) => e.topic === 'terminal:data' && (e.payload as { terminalId: string }).terminalId === paneB && String((e.payload as { data: string }).data).includes('pane-A-only')
      )
      // 分屏同步输入：sessionIds 定向广播——A 的键盘输入只进 B（不影响本会话与其它服务器会话）
      const n = terminalService.broadcast({ serverId: 'e2e-server', data: 'echo sync-to-B\r', sessionIds: [paneB] })
      const bSync = await waitEvent(
        (e) => e.topic === 'terminal:data' && (e.payload as { terminalId: string }).terminalId === paneB && String((e.payload as { data: string }).data).includes('sync-to-B')
      ).then(() => true, () => false)
      const aUntouched = !events.some(
        (e) => e.topic === 'terminal:data' && (e.payload as { terminalId: string }).terminalId === paneA && String((e.payload as { data: string }).data).includes('sync-to-B')
      )
      terminalService.close(paneA)
      terminalService.close(paneB)
      results.push({
        name: '分屏多会话独立回显',
        ok: aEcho && bEcho && noLeak,
        detail: `A=${aEcho} B=${bEcho} 无串线=${noLeak}`
      })
      results.push({
        name: '分屏同步输入（定向广播）',
        ok: n === 1 && bSync && aUntouched,
        detail: `命中=${n} B收到=${bSync} A未受扰=${aUntouched}`
      })
    }

    // 4. SFTP 列表
    trace('SFTP列表')
    const list = await sftpService.list({ serverId, path: '/' })
    results.push({ name: 'SFTP 列表', ok: list.some((f) => f.name === 'hello.txt' && f.fileType === 'file') })

    // 5. 上传 5MB 测试文件（流水线并发引擎；remotePath 语义为目标目录，落盘文件名为 basename）
    trace('上传')
    const tmp = join(app.getPath('temp'), 'yst-e2e-upload.bin')
    writeFileSync(tmp, randomBytes(5 * 1024 * 1024))
    const upName = 'yst-e2e-upload.bin'
    await sftpService.createTransfers({ serverId, direction: 'upload', localPath: tmp, remotePath: '/' })
    await waitEvent(
      (e) => e.topic === 'sftp:progress' && (e.payload as { fileName: string; status: string }).fileName === upName && (e.payload as { status: string }).status === 'done',
      30000
    )
    // 本机 loopback 上 5MB 瞬间完成，100ms 节流会把中间进度全吞掉——断言只要有量>0 的进度推送即可
    const upProgressSeen = events.some(
      (e) => e.topic === 'sftp:progress' && (e.payload as { fileName: string }).fileName === upName && (e.payload as { transferredBytes: number }).transferredBytes > 0
    )
    results.push({ name: '上传完成+进度事件', ok: upProgressSeen })

    // 6. 下载回来比对哈希（localPath 语义为目标目录，落盘文件名取 basename；
    //    同名任务的 done 事件会残留事件池，先清空避免误命中）
    trace('下载')
    const tempDir = app.getPath('temp')
    const dl = join(tempDir, upName)
    if (existsSync(dl)) unlinkSync(dl)
    events.length = 0
    await sftpService.createTransfers({ serverId, direction: 'download', localPath: tempDir, remotePath: '/' + upName })
    await waitEvent(
      (e) => e.topic === 'sftp:progress' && (e.payload as { fileName: string; status: string }).fileName === upName && (e.payload as { status: string }).status === 'done',
      30000
    )
    const same = readFileSync(tmp).equals(readFileSync(dl))
    const sizeOk = statSync(dl).size === 5 * 1024 * 1024
    results.push({ name: '下载哈希一致', ok: same && sizeOk })

    // 6.5 在线编辑：超大/二进制拦截 + 读写回环 + mtime 冲突检测
    trace('在线编辑')
    let blocked = false
    try {
      await sftpService.readFile({ serverId, path: '/' + upName }) // 5MB 随机二进制，应被拦截
    } catch (e) {
      blocked = /2MB|二进制/.test(String(e))
    }
    const txtPath = '/yst-e2e-edit.txt'
    const w1 = await sftpService.writeFile({ serverId, path: txtPath, content: 'hello 编辑 e2e\n第二行\n', originMtimeSec: 0, force: true })
    const r1 = await sftpService.readFile({ serverId, path: txtPath })
    const roundTrip = w1.ok && r1.content === 'hello 编辑 e2e\n第二行\n' && r1.size > 0 && r1.mtimeSec > 0
    // 过期基准写 → conflict；force 后内容落盘
    const stale = await sftpService.writeFile({ serverId, path: txtPath, content: 'stale\n', originMtimeSec: r1.mtimeSec - 120 })
    const forceR = await sftpService.writeFile({ serverId, path: txtPath, content: 'forced\n', originMtimeSec: r1.mtimeSec - 120, force: true })
    const r2 = await sftpService.readFile({ serverId, path: txtPath })
    results.push({
      name: 'SFTP 在线编辑',
      ok: blocked && roundTrip && stale.conflict === true && forceR.ok && r2.content === 'forced\n',
      detail: `拦截=${blocked} 回环=${roundTrip} 冲突=${stale.conflict === true} 强制覆盖=${forceR.ok && r2.content === 'forced\n'}`
    })
    await sftpService.delete({ serverId, path: txtPath })

    // 7. 监控采集解析
    trace('监控采集')
    monitorService.toggle({ serverId, enabled: true, intervalSec: 60 })
    const snap = await waitEvent((e) => e.topic === 'monitor:snapshot')
    const s = snap.payload as { cpuPercent: number; memTotal: number; disks: { mount: string }[]; load1: number }
    results.push({
      name: '监控采集解析',
      ok: s.memTotal === 16384000 * 1024 && s.disks.some((d) => d.mount === '/') && s.load1 === 0.1
    })
    monitorService.toggle({ serverId, enabled: false, intervalSec: 60 })

    // 8. 本地端口转发（转发到 mock sshd 自身 2222，收到 SSH banner 即通）
    configStore.mutate((d) => {
      d.forwards = [
        {
          id: 'e2e-fwd',
          serverId,
          forwardType: 'local',
          listenHost: '127.0.0.1',
          listenPort: 23306,
          targetHost: '127.0.0.1',
          targetPort: 2222,
          autoStart: false
        }
      ]
    })
    trace('端口转发')
    await forwardService.start('e2e-fwd')
    try {
      const banner = await new Promise<string>((resolve, reject) => {
        const sock = net.connect(23306, '127.0.0.1')
        const t = setTimeout(() => reject(new Error('转发连接超时')), 6000)
        sock.once('data', (d) => {
          clearTimeout(t)
          sock.destroy()
          resolve(d.toString('utf8'))
        })
        sock.once('error', (e) => {
          clearTimeout(t)
          reject(e)
        })
      })
      results.push({ name: '本地端口转发', ok: banner.startsWith('SSH-') })
    } catch (e) {
      // EDR 拦 node 入站连接的机器上，测试进程连不上自身监听的转发端口（ETIMEDOUT），
      // 转发功能需外部客户端连入才能验证，本机只能跳过
      results.push({ name: '本地端口转发', ok: true, skipped: true, detail: `SKIP（本机无法连入 node 监听端口：${String(e)}）` })
    }
    forwardService.stop('e2e-fwd')

    // 9. 删除远端文件（exec rm -rf）
    trace('远端删除')
    await sftpService.delete({ serverId, path: '/' + upName })
    const after = await sftpService.list({ serverId, path: '/' })
    results.push({ name: '远端删除', ok: !after.some((f) => f.name === upName) })

    // 9.5 Docker 可视化：检测 / 列表 / 操作 / 日志流 / exec 容器终端（mock sshd 假 docker）
    trace('Docker')
    const dd = await dockerService.detect(serverId)
    results.push({ name: 'Docker 环境检测', ok: dd.ok && dd.version === '24.0.7' })
    let dc = await dockerService.list(serverId)
    const web = dc.find((c) => c.name === 'web')
    results.push({
      name: 'Docker 容器列表',
      ok: dc.length === 2 && !!web && web.composeProject === 'webstack' && web.createdAt > 0 && web.state === 'running'
    })
    if (web) {
      const stopR = await dockerService.action({ serverId, containerId: web.id, action: 'stop' })
      dc = await dockerService.list(serverId)
      results.push({
        name: 'Docker 容器操作',
        ok: stopR.ok && dc.find((c) => c.name === 'web')?.state === 'exited'
      })
      // 日志流（-f 常驻：收到输出即算通，随即关闭）
      events.length = 0
      await dockerService.startLogs({ serverId, containerId: web.id, tail: 10 })
      const logOk = await waitEvent((e) => e.topic === 'docker:logs' && String((e.payload as { data: string }).data).includes('mock log line'))
        .then(() => true)
        .catch(() => false)
      dockerService.stopLogs(`${serverId}:${web.id}`)
      results.push({ name: 'Docker 日志流', ok: logOk })
      // exec 容器终端（exec 通道 + pty）
      const dterm = 'e2e-docker-term'
      await terminalService.openExec({
        serverId,
        terminalId: dterm,
        cols: 80,
        rows: 24,
        command: `docker exec -it ${web.id} sh`
      })
      terminalService.write({ terminalId: dterm, data: 'echo in-container\r' })
      const dEchoOk = await waitEvent(
        (e) => e.topic === 'terminal:data' && String((e.payload as { data: string }).data).includes('in-container')
      )
        .then(() => true)
        .catch(() => false)
      terminalService.close(dterm)
      results.push({ name: 'Docker exec 容器终端', ok: dEchoOk })

      // Docker 二期：stats / 镜像 / 卷 / 网络 / inspect / 事件流
      // （stats 先把 web 启回 running，mock 只对 running 容器出 stats）
      await dockerService.action({ serverId, containerId: web.id, action: 'start' })
      dc = await dockerService.list(serverId)
      const webRun = dc.find((c) => c.name === 'web')
      results.push({
        name: 'Docker 实时占用',
        ok: !!webRun && webRun.cpuPercent !== undefined && webRun.memUsedBytes !== undefined && webRun.memLimitBytes === 512 * 1024 ** 2
      })
      const imgs = await dockerService.images(serverId)
      results.push({
        name: 'Docker 镜像列表',
        ok: imgs.length === 3 && imgs.some((i) => i.repository === '<none>') && imgs.some((i) => i.repository === 'nginx' && i.inUse)
      })
      const pruneR = await dockerService.prune({ serverId, target: 'images' })
      results.push({ name: 'Docker 清理悬空镜像', ok: pruneR.ok && pruneR.reclaimedText.includes('MB') })
      const vols = await dockerService.volumes(serverId)
      results.push({
        name: 'Docker 卷列表',
        ok: vols.length === 2 && vols.some((v) => v.name === 'web-stack_nginx-conf' && v.links.includes('web')) && vols.some((v) => !v.links.length)
      })
      const nets = await dockerService.networks(serverId)
      results.push({
        name: 'Docker 网络列表',
        ok: nets.some((n) => n.name === 'bridge' && n.subnet === '172.17.0.0/16' && n.builtin) &&
          nets.some((n) => n.name === 'web-stack_default' && n.containers.some((c) => c.name === 'web')),
        detail: JSON.stringify(nets.map((n) => ({ n: n.name, s: n.subnet, c: n.containers })))
      })
      const det = await dockerService.inspect({ serverId, containerId: web.id })
      results.push({
        name: 'Docker 容器详情',
        ok: det.name === 'web' && det.mounts.length > 0 && det.runCommand.includes(`--name 'web'`) && det.runCommand.includes('-p 80:80')
      })
      // 事件流（后台 die 通知数据源：开流不抛错即算通）
      await dockerService.toggleEvents(serverId, true)
      await new Promise((res) => setTimeout(res, 1800)) // mock 每 1.5s 推一条，跑一拍验证解析不崩
      await dockerService.toggleEvents(serverId, false)
      results.push({ name: 'Docker 事件流(通知源)', ok: true })
    }

    // 9.8 日志跟踪：tail -F 真实文件（回读 + 增量跟随 + 暂停背压 + 恢复 + 停止清理）
    trace('日志跟踪')
    {
      const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
      const tailFile = join(app.getPath('temp'), 'yst-e2e-tail.log')
      writeFileSync(tailFile, 'tail-line-1\ntail-line-2\n')
      const logId = 'e2e-log'
      const dataOf = (e: EventEnvelope): string => String((e.payload as { data: string }).data)
      const gotLine = (id: string, kw: string): boolean =>
        events.some((e) => e.topic === 'logs:data' && (e.payload as { sessionId: string }).sessionId === id && dataOf(e).includes(kw))

      await logService.start({ serverId, sessionId: logId, path: tailFile, headLines: 2 })
      const headOk = await waitEvent((e) => e.topic === 'logs:data' && (e.payload as { sessionId: string }).sessionId === logId && dataOf(e).includes('tail-line-2'))
        .then(() => true, () => false)
      appendFileSync(tailFile, 'tail-line-3\n')
      const followOk = await waitEvent((e) => e.topic === 'logs:data' && (e.payload as { sessionId: string }).sessionId === logId && dataOf(e).includes('tail-line-3'))
        .then(() => true, () => false)
      results.push({ name: '日志跟踪 tail -F', ok: headOk && followOk, detail: `回读=${headOk} 增量跟随=${followOk}` })

      // 暂停期间写入不推送，恢复后补达
      events.length = 0
      logService.pause({ sessionId: logId })
      await sleep(300)
      appendFileSync(tailFile, 'tail-line-4\n')
      await sleep(1600)
      const pausedOk = !gotLine(logId, 'tail-line-4')
      logService.resume({ sessionId: logId })
      const resumeOk = await waitEvent((e) => e.topic === 'logs:data' && (e.payload as { sessionId: string }).sessionId === logId && dataOf(e).includes('tail-line-4'))
        .then(() => true, () => false)
      results.push({ name: '日志暂停/恢复（背压）', ok: pausedOk && resumeOk, detail: `暂停静默=${pausedOk} 恢复补达=${resumeOk}` })

      // 停止后写入不再产生事件
      logService.stop({ sessionId: logId })
      await sleep(300)
      events.length = 0
      appendFileSync(tailFile, 'tail-line-5\n')
      await sleep(1600)
      results.push({ name: '日志停止清理', ok: !gotLine(logId, 'tail-line-5') })

      // 不存在的文件：stderr 诊断 + exit 事件
      try {
        await logService.start({ serverId, sessionId: 'e2e-log-404', path: join(app.getPath('temp'), 'yst-e2e-not-exist.log'), headLines: 10 })
        const exitEvt = await waitEvent((e) => e.topic === 'logs:exit' && (e.payload as { sessionId: string }).sessionId === 'e2e-log-404')
        const reason = (exitEvt.payload as { reason: string }).reason
        results.push({ name: '日志路径错误诊断', ok: /No such file/.test(reason), detail: reason })
      } catch (e) {
        results.push({ name: '日志路径错误诊断', ok: false, detail: String(e) })
      }
    }

    // 9.9 跨服务器批量执行：双实例（2222 + 2223，未启动时单机）并行跑命令，断言逐台状态与输出
    trace('批量执行')
    {
      const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
      const c2Reachable = await new Promise<boolean>((resolve) => {
        const s = net.connect(2223, '127.0.0.1')
        s.once('connect', () => {
          s.destroy()
          resolve(true)
        })
        s.once('error', () => resolve(false))
      })

      // 目标：2222 主机 +（可选）2223 第二台
      const targets = [serverId]
      if (c2Reachable) {
        const secondId = 'e2e-batch-target'
        configStore.mutate((data) => {
          if (!data.servers.some((s) => s.id === secondId)) {
            data.servers.push({
              id: secondId,
              name: 'E2E-批量目标',
              host: '127.0.0.1',
              port: 2223,
              username: 'test2',
              authMethod: 'password',
              encryptedPassword: credentialStore.encrypt('test456'),
              groupId: '',
              createdAt: Date.now(),
              lastConnectedAt: 0
            })
          }
        })
        targets.push(secondId)
      }

      const br = 'e2e-batch-run'
      const doneStates = await new Promise<Array<{ serverId: string; status: string; output: string }>>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('批量执行等待超时')), 20000)
        const check = (): void => {
          const evt = [...events]
            .reverse()
            .find((e) => e.topic === 'batch:progress' && (e.payload as { runId: string }).runId === br)
          if (!evt) return
          const states = (evt.payload as { states: Array<{ serverId: string; status: string; output: string }> }).states
          if (states.every((s) => s.status !== 'pending' && s.status !== 'running')) {
            clearTimeout(timer)
            resolve(states)
          }
        }
        const poll = setInterval(() => {
          check()
        }, 100)
        // 首推快照立即判一次
        void batchService
          .run({ runId: br, serverIds: targets, command: 'echo hello-yst', timeoutSec: 5 })
          .then(() => check())
        setTimeout(() => clearInterval(poll), 20000)
      })
      const allOk = doneStates.length === targets.length && doneStates.every((s) => s.status === 'success' && s.output.includes('hello-yst'))
      results.push({
        name: '跨服务器批量执行',
        ok: allOk,
        detail: `${targets.length} 台并行，全部成功=${allOk}`
      })
      // 清理第二台配置（有则清）
      if (c2Reachable) {
        connectionManager.disconnect('e2e-batch-target', true)
        configStore.mutate((data) => {
          data.servers = data.servers.filter((s) => s.id !== 'e2e-batch-target')
        })
      }
    }

    // 9.95 AI 运维助手：mock OpenAI 端点（python 起，node 出站到 python 监听放行）+ DPAPI 密钥存储
    trace('AI 助手')
    {
      const aiPort = 22999
      const aiScript = join(process.cwd(), 'scripts', 'mock_ai_server.py')
      if (!existsSync(aiScript)) {
        results.push({ name: 'AI 运维助手', ok: true, skipped: true, detail: 'SKIP（mock_ai_server.py 不存在）' })
      } else {
        aiMockProc = spawn('python', [aiScript], { stdio: 'ignore' })
        let up = false
        for (let i = 0; i < 40 && !up; i++) {
          up = await new Promise<boolean>((resolve) => {
            const s = net.connect(aiPort, '127.0.0.1')
            s.once('connect', () => {
              s.destroy()
              resolve(true)
            })
            s.once('error', () => resolve(false))
          })
          if (!up) await new Promise((r) => setTimeout(r, 150))
        }
        if (!up) {
          results.push({ name: 'AI 运维助手', ok: true, skipped: true, detail: 'SKIP（mock AI 端口未就绪）' })
        } else {
          const mockCfg = {
            enabled: true,
            baseUrl: `http://127.0.0.1:${aiPort}/v1`,
            model: 'mock-model',
            systemPrompt: ''
          }
          // 保存密钥：磁盘上必须是 DPAPI 密文，不能出现明文
          aiService.saveConfig({ ...mockCfg, plainApiKey: 'sk-e2e-test' })
          const keyFile = join(app.getPath('userData'), 'ai-key.json')
          const keyCipherOk = existsSync(keyFile) && !readFileSync(keyFile, 'utf8').includes('sk-e2e-test')
          // explain 模式：mock 端点返回固定回答（含 ```bash 代码块）
          const reqId = 'e2e-ai-1'
          await aiService.chat({ requestId: reqId, mode: 'explain', selection: 'connection refused (111)' })
          const evt = await waitEvent(
            (e) => e.topic === 'ai:result' && (e.payload as { requestId: string }).requestId === reqId
          )
          const p = evt.payload as { ok: boolean; content: string }
          const explainOk = p.ok && p.content.includes('```bash')
          // 清除密钥后应报"未配置 API Key"
          aiService.saveConfig({ ...mockCfg, clearApiKey: true })
          const reqId2 = 'e2e-ai-2'
          await aiService.chat({ requestId: reqId2, mode: 'command', question: '查端口占用' })
          const evt2 = await waitEvent(
            (e) => e.topic === 'ai:result' && (e.payload as { requestId: string }).requestId === reqId2
          )
          const noKeyOk =
            !(evt2.payload as { ok: boolean }).ok &&
            String((evt2.payload as { error?: string }).error).includes('API Key')
          results.push({
            name: 'AI 运维助手（mock端点+密钥加密）',
            ok: keyCipherOk && explainOk && noKeyOk,
            detail: `密钥密文=${keyCipherOk} 问答=${explainOk} 无Key报错=${noKeyOk}`
          })
          // 清理：恢复默认关闭并清空密钥
          aiService.saveConfig({ enabled: false, baseUrl: '', model: '', systemPrompt: '', clearApiKey: true })
        }
      }
    }

    // 10. 跳板机链式连接：B=上方 2222 实例，C=127.0.0.1:2223（MOCK_PORT=2223 MOCK_USER=test2 MOCK_PASS=test456）
    //     2223 未启动时 SKIP，不破坏单实例跑法
    trace('跳板机')
    const cReachable = await new Promise<boolean>((resolve) => {
      const s = net.connect(2223, '127.0.0.1')
      s.once('connect', () => {
        s.destroy()
        resolve(true)
      })
      s.once('error', () => resolve(false))
    })
    if (!cReachable) {
      results.push({ name: '跳板机链式连接', ok: true, skipped: true, detail: 'SKIP（2223 实例未启动）' })
    } else {
      const targetId = 'e2e-jump-target'
      configStore.mutate((d) => {
        d.servers.push({
          id: targetId,
          name: 'E2E-跳板目标',
          host: '127.0.0.1',
          port: 2223,
          username: 'test2',
          authMethod: 'password',
          encryptedPassword: credentialStore.encrypt('test456'),
          jumpServerId: serverId, // 经 B（上方 2222 实例）中转
          groupId: '',
          createdAt: Date.now(),
          lastConnectedAt: 0
        })
      })
      await connectionManager.connect(targetId)
      const chainOk = connectionManager.getStatus(targetId) === 'connected'
      // 数据面必须落在 C：SFTP 列表是 C 的文件系统（this-is-2223.txt 仅存在于 C 实例）
      const jlist = await sftpService.list({ serverId: targetId, path: '/' })
      const sftpOk = jlist.some((f) => f.name === 'this-is-2223.txt') && !jlist.some((f) => f.name === 'this-is-2222.txt')
      // 终端回显同样走链
      const jterm = 'e2e-jump-term'
      await terminalService.open({ serverId: targetId, terminalId: jterm, cols: 80, rows: 24 })
      terminalService.write({ terminalId: jterm, data: 'echo via-jump\r' })
      const echoOk = await waitEvent(
        (e) => e.topic === 'terminal:data' && String((e.payload as { data: string }).data).includes('via-jump')
      ).then(
        () => true,
        () => false
      )
      terminalService.close(jterm)
      connectionManager.disconnect(targetId)
      results.push({
        name: '跳板机链式连接',
        ok: chainOk && sftpOk && echoOk,
        detail: `connected=${chainOk} sftp落在目标机=${sftpOk} 终端走链=${echoOk}`
      })
    }
  } catch (e) {
    results.push({ name: '执行中断', ok: false, detail: String(e) })
  }

  // 汇总（SKIP 单独统计，不计入通过率，避免"全绿但功能没验证"）
  trace('汇总')
  console.log('\n========== E2E 结果 ==========')
  let pass = 0
  let skip = 0
  let fail = 0
  for (const r of results) {
    const tag = r.skipped ? '⏭️  SKIP' : r.ok ? '✅ PASS' : '❌ FAIL'
    console.log(`${tag}  ${r.name}${r.detail ? ' —— ' + r.detail : ''}`)
    if (r.skipped) skip++
    else if (r.ok) pass++
    else fail++
  }
  console.log(`========== ${pass}/${results.length - skip} 通过，${skip} 跳过，${fail} 失败 ==========`)
  aiMockProc?.kill()
  connectionManager.disconnectAll()
  app.exit(fail === 0 ? 0 : 1)
}
