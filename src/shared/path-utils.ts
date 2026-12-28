/** 路径纯函数工具（主/渲染进程共用）：文件对话框上次目录记忆与目录失效回退 */

/**
 * 取路径所在目录：仅按分隔符截取，不访问文件系统（渲染层无 Node 能力）。
 * 兼容 Windows 反斜杠与 POSIX 斜杠；根目录返回自身，无分隔符的相对名返回 "."。
 */
export function parentDir(p: string): string {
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
