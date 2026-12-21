import type { SFTPWrapper } from 'ssh2'
import type {
  NginxActionResult,
  NginxBackupItem,
  NginxBackupListRequest,
  NginxConfFile,
  NginxDetectRequest,
  NginxDetectResult,
  NginxInstance,
  NginxLoadRequest,
  NginxRollbackRequest,
  NginxSaveRequest,
  NginxSaveResult
} from '@shared/types'
import { connectionManager } from './connection-manager'
import { sftpService } from './sftp-service'
import { parseNgx } from './nginx-parser'

/** 容器名白名单字符（防 shell 注入；docker 容器名规范字符集） */
const CONTAINER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/

/** 备份文件保留份数 */
const KEEP_BACKUPS = 10

/**
 * nginx 管理服务：
 * - 自动检测服务器上的全部 nginx 实例（宿主机直装 + 运行中的容器），
 *   宿主机实例直接执行 nginx 命令；容器实例经 docker exec 执行
 * - 配置读写统一走宿主机上的配置目录（容器需把 conf.d 挂载出来才可编辑）
 * - 保存安全链：外部改动检查 → 备份 → 写入 → nginx -t → 失败自动回滚
 */
export const nginxService = {
  /**
   * 环境检测：列出全部可用实例。
   * 宿主机与容器并行探测；容器按镜像名（nginx/openresty）筛出后逐个验证，避免逐个容器瞎试。
   */
  async detect(req: NginxDetectRequest): Promise<NginxDetectResult> {
    const instances: NginxInstance[] = []
    const warnings: string[] = []
    try {
      const host = await this.detectHost(req.serverId)
      if (host) instances.push(host)
      instances.push(...(await this.detectContainers(req.serverId, warnings)))
      // 用户手动指定的容器名：优先补齐（镜像名不规范但确实是 nginx 的场景）
      const manual = req.containerName?.trim()
      if (manual) {
        if (!CONTAINER_NAME_RE.test(manual)) {
          warnings.push('手动指定的容器名不合法（字母数字开头，可含 _ . -）')
        } else if (!instances.some((i) => i.containerName === manual)) {
          const one = await this.detectOneContainer(req.serverId, manual)
          if (one) instances.push(one)
          else warnings.push(`手动指定的容器 ${manual} 内没有找到 nginx（容器是否在运行？）`)
        }
      }
      if (!instances.length) {
        return {
          ok: false,
          instances: [],
          warnings,
          error: '这台服务器上没有检测到 nginx（宿主机与运行中的容器都查过了）'
        }
      }
      return { ok: true, instances, warnings }
    } catch (e) {
      return { ok: false, instances, warnings, error: e instanceof Error ? e.message : String(e) }
    }
  },

  /** 宿主机直装：版本 + conf.d 目录（conf-path 推导，失败回退常见路径） */
  async detectHost(serverId: string): Promise<NginxInstance | null> {
    const v = await this.exec(serverId, 'nginx -v 2>&1 || /usr/sbin/nginx -v 2>&1')
    const vm = v.match(/nginx version: nginx\/([\w.]+)/)
    if (!vm) return null
    const V = await this.exec(serverId, 'nginx -V 2>&1 | grep -o "conf-path=[^ ]*" | head -1')
    const confPath = V.match(/conf-path=(.*)/)
    let confDir = ''
    if (confPath) confDir = confPath[1].replace(/\/nginx\.conf$/, '').replace(/\/+$/, '') + '/conf.d'
    if (!confDir || !(await this.dirExists(serverId, confDir))) {
      for (const d of ['/etc/nginx/conf.d', '/usr/local/nginx/conf/conf.d']) {
        if (await this.dirExists(serverId, d)) {
          confDir = d
          break
        }
      }
    }
    return { key: 'host', mode: 'host', version: vm[1], confDir: confDir || '/etc/nginx/conf.d' }
  },

  /** 运行中的容器：按镜像名筛 nginx/openresty，逐个验证（最多 12 个，防止容器多时检测过慢） */
  async detectContainers(serverId: string, warnings: string[]): Promise<NginxInstance[]> {
    let ps = ''
    try {
      ps = await this.exec(serverId, `docker ps --format '{{.Names}}\t{{.Image}}' 2>/dev/null`)
    } catch {
      warnings.push('Docker 不可用或当前用户无权限，已跳过容器检测')
      return []
    }
    const candidates = ps
      .split('\n')
      .map((line) => line.split('\t'))
      .filter(([name, image]) => !!name && /nginx|openresty/i.test(image ?? ''))
    if (!candidates.length) {
      warnings.push('没有运行中的 nginx 容器（按镜像名含 nginx/openresty 匹配）')
      return []
    }
    if (candidates.length > 12) warnings.push(`共 ${candidates.length} 个候选容器，只验证了前 12 个`)
    const out: NginxInstance[] = []
    for (const [name, image] of candidates.slice(0, 12)) {
      const one = await this.detectOneContainer(serverId, name, image)
      if (one) out.push(one)
    }
    return out
  },

  /** 验证单个容器：容器内 nginx -v + 找配置目录的宿主机挂载 */
  async detectOneContainer(serverId: string, name: string, image?: string): Promise<NginxInstance | null> {
    const v = await this.exec(serverId, `docker exec ${name} nginx -v 2>&1`)
    const vm = v.match(/nginx version: nginx\/([\w.]+)/)
    if (!vm) return null
    const mounts = await this.exec(
      serverId,
      `docker inspect ${name} --format '{{range .Mounts}}{{.Source}}={{.Destination}};{{end}}' 2>/dev/null`
    )
    let confDir = ''
    for (const m of mounts.split(';')) {
      const [src, dst] = m.split('=')
      if (!src || !dst) continue
      if (dst === '/etc/nginx/conf.d') confDir = src
      else if (dst === '/etc/nginx' && !confDir) confDir = `${src.replace(/\/+$/, '')}/conf.d`
    }
    return {
      key: `docker:${name}`,
      mode: 'docker',
      containerName: name,
      image,
      version: vm[1],
      confDir: confDir || undefined,
      // 配置目录没挂载出来时，校验/重载仍可用，但不能读写文件
      note: confDir ? undefined : '该容器的配置目录未挂载到宿主机，无法读写配置文件（仍可校验/重载）'
    }
  },

  /** 加载 conf.d 下全部 .conf 文件（含解析结果；解析失败 ast=null 走文本模式） */
  async load(req: NginxLoadRequest): Promise<NginxConfFile[]> {
    const sftp = await sftpService.get(req.serverId)
    const names = await this.listConfFiles(sftp, req.confDir)
    const out: NginxConfFile[] = []
    for (const name of names) {
      const content = await this.readFile(sftp, `${req.confDir.replace(/\/+$/, '')}/${name}`)
      let ast: NginxConfFile['ast'] = null
      try {
        ast = JSON.parse(JSON.stringify(parseNgx(content))) as NginxConfFile['ast']
      } catch {
        ast = null // 降级文本模式
      }
      out.push({ fileName: name, content, ast })
    }
    return out
  },

  /**
   * 保存安全链：
   * 1) 重读当前文件，与渲染层的 originContent 比对（期间被他人修改则拒绝）
   * 2) 备份当前文件 .bak.yyyyMMdd-HHmmss
   * 3) 写入新内容
   * 4) nginx -t 校验；失败立即用备份内容回滚并返回错误输出
   */
  async save(req: NginxSaveRequest): Promise<NginxSaveResult> {
    const sftp = await sftpService.get(req.serverId)
    const filePath = `${req.confDir.replace(/\/+$/, '')}/${req.fileName}`
    // 新建文件（服务器上还不存在）时基准为空内容；读失败但文件存在则放弃写入
    let current: string
    try {
      current = await this.readFile(sftp, filePath)
    } catch {
      const exists = await new Promise<boolean>((resolve) => sftp.exists(filePath, (ok) => resolve(ok)))
      if (exists) {
        return { ok: false, testOk: false, output: '', error: '读取原文件失败（权限或连接问题），已放弃写入' }
      }
      current = ''
    }
    if (current !== req.originContent) {
      return { ok: false, testOk: false, output: '', error: '文件在编辑期间被其他人修改，已放弃写入；请刷新后重试' }
    }
    // 备份文件名只取一次时间戳（写盘与返回给渲染层的必须是同一个名字）
    const backupName = `${req.fileName}.bak.${this.stamp()}`
    let backupWritten = false
    try {
      await this.writeFile(sftp, `${req.confDir.replace(/\/+$/, '')}/${backupName}`, current)
      backupWritten = true
      await this.writeFile(sftp, filePath, req.content)
    } catch (e) {
      // 主文件以截断方式写入：写一半失败可能已损坏，提示语不能再说"原文件未受影响"
      return {
        ok: false,
        testOk: false,
        output: '',
        error: backupWritten
          ? `写入失败：${String(e)}（原内容已保留在备份 ${backupName} 中，可回滚恢复）`
          : `写入失败：${String(e)}（备份未生成，原文件未受影响）`
      }
    }
    // 校验；失败自动回滚
    const t = await this.test(req)
    if (!t.ok) {
      await this.writeFile(sftp, filePath, current)
      return {
        ok: false,
        testOk: false,
        output: t.output,
        error: 'nginx -t 校验失败，已自动回滚为原配置（未生效）',
        backupName
      }
    }
    await this.pruneBackups(sftp, req.confDir, req.fileName)
    return { ok: true, testOk: true, output: t.output, backupName }
  },

  /** nginx -t 语法校验（成功必须两行标志都在；权限类失败会先打出 syntax is ok 再报错，不能只看第一行） */
  async test(req: { serverId: string; mode: 'host' | 'docker'; containerName?: string }): Promise<NginxActionResult> {
    const cmd = await this.nginxCmd(req, 'nginx -t')
    const out = await this.exec(req.serverId, `${cmd} 2>&1`)
    const ok =
      /test is successful/i.test(out) ||
      (/syntax is ok/i.test(out) && !/emerg|error|failed|denied|permission/i.test(out))
    return { ok, output: out.trim() }
  },

  /** 平滑重载 */
  async reload(req: { serverId: string; mode: 'host' | 'docker'; containerName?: string }): Promise<NginxActionResult> {
    const cmd = await this.nginxCmd(req, 'nginx -s reload')
    const out = await this.exec(req.serverId, `${cmd} 2>&1`)
    return { ok: !/error|failed|emerg/i.test(out), output: out.trim() || '(无输出，通常即成功)' }
  },

  /** 备份列表（按时间倒序） */
  async backups(req: NginxBackupListRequest): Promise<NginxBackupItem[]> {
    const sftp = await sftpService.get(req.serverId)
    const dir = req.confDir.replace(/\/+$/, '')
    const entries = await new Promise<{ filename: string; longname: string; attrs: { size: number } }[]>(
      (resolve, reject) => {
        sftp.readdir(dir, (err, list) => (err ? reject(err) : resolve(list as never)))
      }
    )
    const prefix = `${req.fileName}.bak.`
    return entries
      .filter((e) => e.filename.startsWith(prefix))
      .map((e) => ({
        name: e.filename,
        time: e.filename.slice(prefix.length),
        size: e.attrs.size ?? 0
      }))
      .sort((a, b) => b.time.localeCompare(a.time))
  },

  /** 回滚：当前文件先备份，再用备份覆盖 */
  async rollback(req: NginxRollbackRequest): Promise<{ ok: boolean; error?: string }> {
    const sftp = await sftpService.get(req.serverId)
    const dir = req.confDir.replace(/\/+$/, '')
    const filePath = `${dir}/${req.fileName}`
    const backupPath = `${dir}/${req.backupName}`
    const nameOk = CONTAINER_NAME_RE.test(req.backupName) || /^[\w.-]+$/.test(req.backupName)
    if (!nameOk) return { ok: false, error: '非法的备份文件名' }
    const current = await this.readFile(sftp, filePath)
    const backup = await this.readFile(sftp, backupPath)
    await this.writeFile(sftp, `${filePath}.bak.${this.stamp()}`, current)
    await this.writeFile(sftp, filePath, backup)
    return { ok: true }
  },

  // ============ 内部工具 ============

  /** 按部署方式包装 nginx 命令（docker 模式校验容器名防注入） */
  async nginxCmd(req: { mode: 'host' | 'docker'; containerName?: string }, cmd: string): Promise<string> {
    if (req.mode === 'docker') {
      const name = req.containerName?.trim() ?? ''
      if (!CONTAINER_NAME_RE.test(name)) throw new Error('请先填写合法的 Docker 容器名')
      return `docker exec ${name} ${cmd}`
    }
    return cmd
  },

  /** exec 执行命令并收集全部输出 */
  async exec(serverId: string, cmd: string): Promise<string> {
    const client = await connectionManager.ensure(serverId)
    return new Promise<string>((resolve, reject) => {
      client.exec(cmd, (err, stream) => {
        if (err) return reject(err)
        let out = ''
        stream.on('data', (d: Buffer) => (out += d.toString('utf8')))
        stream.on('close', () => resolve(out))
        stream.stderr?.on('data', (d: Buffer) => (out += d.toString('utf8')))
      })
    })
  },

  /** 目录是否存在（exec test） */
  async dirExists(serverId: string, dir: string): Promise<boolean> {
    const safe = `'` + dir.replace(/'/g, `'\\''`) + `'`
    const out = await this.exec(serverId, `test -d ${safe} && echo yes || echo no`)
    return out.includes('yes')
  },

  /** 列出 conf.d 下 .conf 文件名（排序） */
  async listConfFiles(sftp: SFTPWrapper, confDir: string): Promise<string[]> {
    const dir = confDir.replace(/\/+$/, '')
    const entries = await new Promise<{ filename: string }[]>((resolve, reject) => {
      sftp.readdir(dir, (err, list) => (err ? reject(err) : resolve(list as never)))
    })
    return entries.map((e) => e.filename).filter((n) => n.endsWith('.conf')).sort()
  },

  /** SFTP 读文本 */
  async readFile(sftp: SFTPWrapper, path: string): Promise<string> {
    const chunks: Buffer[] = []
    return new Promise<string>((resolve, reject) => {
      const rs = sftp.createReadStream(path, { encoding: 'utf8' })
      rs.on('data', (c: Buffer | string) => chunks.push(Buffer.from(c)))
      rs.on('error', reject)
      rs.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    })
  },

  /** SFTP 写文本 */
  async writeFile(sftp: SFTPWrapper, path: string, content: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const ws = sftp.createWriteStream(path)
      ws.on('error', reject)
      ws.on('close', () => resolve())
      ws.end(content, 'utf8')
    })
  },

  /** 时间戳（备份文件名用） */
  stamp(): string {
    const d = new Date()
    const p = (x: number): string => String(x).padStart(2, '0')
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
  },

  /** 只保留最近 N 份备份 */
  async pruneBackups(sftp: SFTPWrapper, confDir: string, fileName: string): Promise<void> {
    try {
      const dir = confDir.replace(/\/+$/, '')
      const entries = await new Promise<{ filename: string }[]>((resolve, reject) => {
        sftp.readdir(dir, (err, list) => (err ? reject(err) : resolve(list as never)))
      })
      const prefix = `${fileName}.bak.`
      const olds = entries.map((e) => e.filename).filter((n) => n.startsWith(prefix)).sort().reverse()
      for (const n of olds.slice(KEEP_BACKUPS)) {
        await new Promise<void>((resolve) => sftp.unlink(`${dir}/${n}`, () => resolve()))
      }
    } catch {
      /* 清理失败不影响主流程 */
    }
  }
}
