import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { app } from 'electron'
import { dirname, join } from 'path'
import { credentialStore } from './credential-store'

/**
 * AI API Key 持久化：userData/ai-key.json，密钥经 DPAPI（safeStorage）加密后落盘。
 * 单独成文件而不放 config.json：settings 由渲染层整包回写，独立文件避免被误覆盖，也保证明文只在主进程出现。
 */
class AiKeyStore {
  private get file(): string {
    return join(app.getPath('userData'), 'ai-key.json')
  }

  /** 读取解密后的密钥（未配置/解密失败返回空串） */
  get(): string {
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as { cipher?: string }
      return raw.cipher ? credentialStore.decrypt(raw.cipher) : ''
    } catch {
      return ''
    }
  }

  /** 是否已配置密钥 */
  has(): boolean {
    return !!this.get()
  }

  /** 原子写入密文（临时文件 + rename） */
  private writeCipher(cipher: string): void {
    mkdirSync(dirname(this.file), { recursive: true })
    const tmp = `${this.file}.tmp`
    writeFileSync(tmp, JSON.stringify({ cipher }), 'utf8')
    renameSync(tmp, this.file)
  }

  /** 保存明文密钥（加密后落盘）；加密/写盘失败抛错，由上层提示用户 */
  set(plain: string): void {
    const cipher = credentialStore.encrypt(plain)
    this.writeCipher(cipher)
  }

  /** 清除密钥 */
  clear(): void {
    this.writeCipher('')
  }
}

export const aiKeyStore = new AiKeyStore()
