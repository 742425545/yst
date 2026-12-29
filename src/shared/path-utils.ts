/** 路径纯函数工具（主/渲染进程共用）：文件对话框上次目录记忆与目录失效回退 */

/**
 * 取路径所在目录：仅按分隔符截取，不访问文件系统（渲染层无 Node 能力）。
 * 兼容 Windows 反斜杠与 POSIX 斜杠；根目录/UNC 共享根返回自身，无分隔符的相对名返回 "."。
 */
export function parentDir(p: string): string {
  // UNC 根（\\server\share）及主机根（\\server）不能再向上，否则会退化成本机盘符根
  if (/^\\\\[^\\]+\\[^\\]+\\?$/.test(p) || /^\\\\[^\\]+\\?$/.test(p)) return p.replace(/\\+$/, '')
  const i = Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/'))
  if (i < 0) return '.'
  const dir = p.slice(0, i)
  if (!dir) return p[0]
  return /^[A-Za-z]:$/.test(dir) ? dir + p[i] : dir
}

/**
 * 返回可用的起始路径：p 存在则原样返回，否则逐级向上找存在的父目录，都没有返回 undefined。
 * 存在性判断由调用方注入（主进程用 existsSync），用于系统文件对话框默认位置的失效回退。
 */
export function resolveExistingPath(
  p: string | undefined,
  exists: (path: string) => boolean
): string | undefined {
  let cur = p
  while (cur) {
    if (exists(cur)) return cur
    const up = parentDir(cur)
    if (up === cur) break
    cur = up
  }
  return undefined
}

/** Windows 保留设备名（CON/NUL/COM1 等，带或不带扩展名都不能作为普通文件名） */
const WINDOWS_RESERVED_FILE_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i

/**
 * 校验远端文件名能否安全地作为本机（Windows）单级文件名：
 * 非法/危险名返回 null（路径分隔符、盘符冒号、控制字符、保留设备名、过长等）。
 * 用于 SFTP 下载与 Zmodem 接收，防止恶意服务端通过文件名跳出目标目录。
 */
export function sanitizeDownloadName(name: string): string | null {
  if (typeof name !== 'string') return null
  // 结尾点/空格在 Windows 上会被静默截掉，可能造成同名覆盖或语义变化（先按原始名判断）
  if (/[. ]$/.test(name)) return null
  const n = name.trim()
  if (!n || n === '.' || n === '..') return null
  // Windows 非法字符与路径分隔符（含反斜杠，防止 POSIX 文件名在 Windows 上被拆成多级路径）
  if (/[<>:"/\\|?*\u0000-\u001f]/.test(n)) return null
  if (WINDOWS_RESERVED_FILE_RE.test(n)) return null
  if (n.length > 200) return null
  return n
}
