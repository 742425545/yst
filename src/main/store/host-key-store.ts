import { app } from 'electron'
import { createHash } from 'crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'

/** 已记录的主机密钥条目 */
interface KnownHostEntry {
  /** 主机公钥原始字节（base64） */
  key: string
  /** 最近验证/写入时间（毫秒时间戳） */
  updatedAt: number
}

type KnownHosts = Record<string, KnownHostEntry>

const FILE_NAME = 'known-hosts.json'

/** 主机密钥指纹（OpenSSH SHA256 风格，便于用户人工核对） */
export function hostKeyFingerprint(key: Buffer): string {
  return 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '')
}

/**
 * 主机密钥信任存储：userData/known-hosts.json（TOFU：首次连接记录，之后必须一致）。
 * 密钥变化时拒绝连接并提示，防止中间人伪装服务器窃取密码/劫持会话。
 */
class HostKeyStore {
  private cache: KnownHosts | null = null
  /** 最近一次校验失败原因（按 host:port 暂存，供连接错误提示使用） */
  private readonly lastErrors = new Map<string, string>()

  private get file(): string {
    return join(app.getPath('userData'), FILE_NAME)
  }

  private load(): KnownHosts {
    if (this.cache) return this.cache
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as KnownHosts
      this.cache = raw && typeof raw === 'object' ? raw : {}
    } catch {
      this.cache = {}
    }
    return this.cache
  }

  private save(all: KnownHosts): void {
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      const tmp = `${this.file}.tmp`
      writeFileSync(tmp, JSON.stringify(all, null, 2), 'utf8')
      renameSync(tmp, this.file)
    } catch (e) {
      console.error('保存主机密钥记录失败', e)
    }
  }

  private id(host: string, port: number): string {
    return `${host.trim().toLowerCase()}:${port}`
  }

  /** 校验主机密钥（同步，可直接作为 ssh2 hostVerifier 返回值） */
  verify(host: string, port: number, key: Buffer | string): boolean {
    // E2E 自测每次 mock_sshd 都会生成新密钥，隔离模式下跳过固定校验
    if (process.env.YST_E2E === '1') return true
    const blob = Buffer.isBuffer(key) ? key : Buffer.from(key)
    const current = blob.toString('base64')
    const hostId = this.id(host, port)
    const all = this.load()
    const known = all[hostId]
    if (!known) {
      all[hostId] = { key: current, updatedAt: Date.now() }
      this.save(all)
      this.lastErrors.delete(hostId)
      return true
    }
    if (known.key === current) {
      this.lastErrors.delete(hostId)
      return true
    }
    const fp = hostKeyFingerprint(blob)
    const msg = `主机密钥已变化（${host}:${port}，${fp}）。可能是中间人攻击；如确认服务器更换了密钥，请删除配置目录下的 ${FILE_NAME} 后重试`
    this.lastErrors.set(hostId, msg)
    console.error(msg)
    return false
  }

  /** 取出并清除某主机的最近一次校验失败原因 */
  takeError(host: string, port: number): string | undefined {
    const hostId = this.id(host, port)
    const msg = this.lastErrors.get(hostId)
    this.lastErrors.delete(hostId)
    return msg
  }
}

export const hostKeyStore = new HostKeyStore()
