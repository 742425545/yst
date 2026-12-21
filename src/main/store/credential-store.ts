import { safeStorage } from 'electron'

/**
 * 凭据加密存储：使用 Electron safeStorage（Windows 上为 DPAPI，绑定当前系统用户）
 * - 加密结果以 base64 存入 config.json，只有同一 Windows 账户能解密
 * - safeStorage 不可用时退化为 base64 明文（加 "plain:" 前缀标识），仅理论上存在于异常环境
 */
export const credentialStore = {
  /** 加密明文，返回可持久化的字符串 */
  encrypt(plain: string): string {
    if (!plain) return ''
    if (safeStorage.isEncryptionAvailable()) {
      return safeStorage.encryptString(plain).toString('base64')
    }
    return 'plain:' + Buffer.from(plain, 'utf-8').toString('base64')
  },

  /** 解密密文，空串原样返回 */
  decrypt(cipher: string | undefined): string {
    if (!cipher) return ''
    if (cipher.startsWith('plain:')) {
      return Buffer.from(cipher.slice(6), 'base64').toString('utf-8')
    }
    try {
      return safeStorage.decryptString(Buffer.from(cipher, 'base64'))
    } catch (e) {
      console.error('解密凭据失败（可能跨用户/跨机器复制了配置）', e)
      return ''
    }
  }
}
