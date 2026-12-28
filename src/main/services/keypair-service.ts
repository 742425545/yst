import { execFileSync } from 'child_process'
import { mkdirSync, writeFileSync, existsSync, renameSync, unlinkSync } from 'fs'
import { userInfo } from 'os'
import { join } from 'path'
import { utils as ssh2Utils } from 'ssh2'
import type { KeypairGenerateRequest, KeypairGenerateResult } from '@shared/types'

/** Windows 下收紧私钥 NTFS ACL（仅当前用户可读写；mode 0600 在 Windows 上无效） */
function hardenPrivateKeyAcl(path: string): void {
  if (process.platform !== 'win32') return
  try {
    const user = userInfo().username
    execFileSync('icacls', [path, '/inheritance:r', '/grant:r', `${user}:F`], { windowsHide: true, stdio: 'ignore' })
  } catch (e) {
    console.warn('设置私钥 ACL 失败（请检查目录权限）', e instanceof Error ? e.message : e)
  }
}

/** 原子写文本文件（临时文件 + rename），失败清理临时文件 */
function writeAtomic(path: string, content: string, mode?: number): void {
  const tmp = `${path}.tmp-${Date.now()}`
  try {
    writeFileSync(tmp, content, mode ? { mode } : undefined)
    renameSync(tmp, path)
  } catch (e) {
    try {
      unlinkSync(tmp)
    } catch {
      /* ignore */
    }
    throw e
  }
}

/**
 * 密钥生成服务：生成 OpenSSH 格式密钥对（ed25519 / rsa），
 * 输出 <dir>/id_ed25519(.pub) 或 id_rsa(.pub)。
 */
export const keypairService = {
  generate(req: KeypairGenerateRequest): Promise<KeypairGenerateResult> {
    return new Promise((resolve) => {
      try {
        if (!existsSync(req.dir)) mkdirSync(req.dir, { recursive: true })
        const name = req.algorithm === 'ed25519' ? 'id_ed25519' : 'id_rsa'
        const privPath = join(req.dir, name)
        const pubPath = `${privPath}.pub`
        // 已有同名私钥/公钥时拒绝生成，防止选到 ~/.ssh 之类目录把现有密钥静默覆盖掉
        if (existsSync(privPath) || existsSync(pubPath)) {
          resolve({ ok: false, error: `${name} 已存在于该目录；如需重新生成请先删除或换一个目录` })
          return
        }
        const done = (err: Error | null, keyPair: { public: string; private: string }): void => {
          if (err) return resolve({ ok: false, error: err.message })
          let privWritten = false
          try {
            // 先写私钥再写公钥；写盘失败时清理私钥，避免留下半成品阻止重试
            writeAtomic(privPath, keyPair.private, 0o600)
            privWritten = true
            hardenPrivateKeyAcl(privPath)
            writeAtomic(pubPath, keyPair.public + '\n')
            resolve({ ok: true, privateKeyPath: privPath })
          } catch (e) {
            if (privWritten) {
              for (const p of [privPath, pubPath]) {
                try {
                  unlinkSync(p)
                } catch {
                  /* ignore */
                }
              }
            }
            resolve({ ok: false, error: `写文件失败：${String(e)}` })
          }
        }
        // passphrase 为空时不传该字段；带口令时必须同时给 cipher，否则 ssh2 生成会报 Missing cipher name
        const opts: Record<string, unknown> = {}
        if (req.passphrase) Object.assign(opts, { passphrase: req.passphrase, cipher: 'aes256-ctr' })
        if (req.algorithm === 'ed25519') {
          ssh2Utils.generateKeyPair('ed25519', opts as never, done)
        } else {
          opts.bits = req.rsaBits >= 2048 && req.rsaBits <= 16384 ? req.rsaBits : 3072
          ssh2Utils.generateKeyPair('rsa', opts as never, done)
        }
      } catch (e) {
        resolve({ ok: false, error: String(e) })
      }
    })
  }
}
