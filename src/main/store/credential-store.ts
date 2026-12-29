import { safeStorage } from 'electron'

/**
 * 凭据加密存储：使用 Electron safeStorage（Windows 上为 DPAPI，绑定当前系统用户）
 * - 加密结果以 base64 存入 config.json，只有同一 Windows 账户能解密
 * - 加密不可用时拒绝保存（fail-closed），不再静默降级成可逆的 base64 明文
 * - 兼容读取历史遗留的 "plain:" 前缀（旧版降级数据），下次保存时自动转为密文
 */
export const credentialStore = {
  /** 加密明文，返回可持久化的字符串；系统加密不可用时抛错 */
  encrypt(plain: string): string {
    if (!plain) return ''
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error('系统凭据加密不可用（DPAPI/safeStorage 未就绪），已拒绝保存密码')
    }
    return safeStorage.encryptString(plain).toString('base64')
  },

  /** 解密密文，空串原样返回；解密失败抛出可识别错误（调用方决定提示方式） */
  decrypt(cipher: string | undefined): string {
    if (!cipher) return ''
    if (cipher.startsWith('plain:')) {
      console.warn('检测到旧版明文降级凭据，将在下次保存时升级为加密存储')
      return Buffer.from(cipher.slice(6), 'base64').toString('utf-8')
    }
    try {
      return safeStorage.decryptString(Buffer.from(cipher, 'base64'))
    } catch (e) {
      console.error('解密凭据失败（可能跨用户/跨机器复制了配置）', e)
      throw new Error('凭据无法解密（可能来自其他 Windows 账户或机器），请重新填写密码')
    }
  }
}
