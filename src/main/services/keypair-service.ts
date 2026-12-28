import { mkdirSync, writeFileSync, existsSync } from 'fs'
import { join } from 'path'
import { utils as ssh2Utils } from 'ssh2'
import type { KeypairGenerateRequest, KeypairGenerateResult } from '@shared/types'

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
        // 已有同名私钥时拒绝生成，防止选到 ~/.ssh 之类目录把现有密钥静默覆盖掉
        if (existsSync(privPath)) {
          resolve({ ok: false, error: `${name} 已存在于该目录；如需重新生成请先删除或换一个目录` })
          return
        }
        const done = (err: Error | null, keyPair: { public: string; private: string }): void => {
          if (err) return resolve({ ok: false, error: err.message })
          try {
            writeFileSync(privPath, keyPair.private, { mode: 0o600 })
            writeFileSync(privPath + '.pub', keyPair.public + '\n')
            resolve({ ok: true, privateKeyPath: privPath })
          } catch (e) {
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
