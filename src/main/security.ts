import { shell } from 'electron'
import { join } from 'path'
import { pathToFileURL } from 'url'

/** 是否属于应用自身的渲染页面（开发服务器同源或打包后的 out/renderer/index.html） */
export function isTrustedRendererUrl(rawUrl: string): boolean {
  if (!rawUrl) return false
  const dev = process.env.ELECTRON_RENDERER_URL
  if (dev) {
    try {
      if (new URL(rawUrl).origin === new URL(dev).origin) return true
    } catch {
      /* 非法 URL 继续走 file 判断 */
    }
  }
  try {
    const u = new URL(rawUrl)
    if (u.protocol !== 'file:') return false
    const expected = pathToFileURL(join(__dirname, '../renderer/index.html'))
    return decodeURIComponent(u.pathname).toLowerCase() === decodeURIComponent(expected.pathname).toLowerCase()
  } catch {
    return false
  }
}

/** 权限校验用的来源判断（file 页面的 requestingOrigin 只有 "file://"） */
export function isTrustedOrigin(origin: string): boolean {
  if (!origin) return false
  if (origin === 'file://') return true
  const dev = process.env.ELECTRON_RENDERER_URL
  if (dev) {
    try {
      return new URL(origin).origin === new URL(dev).origin
    } catch {
      return false
    }
  }
  return false
}

/** 只允许 http/https 交给系统打开（避免 file:/ms-* 等协议处理器被滥用） */
export function isAllowedExternalUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl)
    return u.protocol === 'http:' || u.protocol === 'https:'
  } catch {
    return false
  }
}

export async function openExternalSafe(rawUrl: string): Promise<boolean> {
  if (!isAllowedExternalUrl(rawUrl)) return false
  try {
    await shell.openExternal(rawUrl)
    return true
  } catch (e) {
    console.error('打开外部链接失败', e)
    return false
  }
}
