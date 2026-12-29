/** nginx 配置参数引用/词法工具（主/渲染进程共用，保证表单序列化与解析器一致） */

/** 参数是否需要加引号（含空白、结构符、引号或注释起始符时） */
export function quoteNginxArg(arg: string): string {
  if (!arg) return '""'
  // 已带引号的参数（解析时保留了原引号）直接返回
  if (
    (arg.length >= 2 && arg.startsWith('"') && arg.endsWith('"')) ||
    (arg.length >= 2 && arg.startsWith("'") && arg.endsWith("'"))
  ) {
    return arg
  }
  if (/[\s{};'"#]/.test(arg)) return `'` + arg.replace(/'/g, `\\'`) + `'`
  return arg
}

/**
 * 按 nginx 词法把一行指令（name arg...）拆成 token 数组：
 * 支持单双引号字符串（保留引号与内部转义）与 # 行注释，供表单"自定义指令"编辑使用。
 */
export function tokenizeNginxArgs(src: string): string[] {
  const out: string[] = []
  let i = 0
  const n = src.length
  while (i < n) {
    const c = src[i]
    if (c === ' ' || c === '\t' || c === '\r' || c === '\n') {
      i++
      continue
    }
    if (c === ';') {
      i++
      continue
    }
    if (c === '#') break
    if (c === '"' || c === "'") {
      const quote = c
      let j = i + 1
      let val = ''
      while (j < n && src[j] !== quote) {
        if (src[j] === '\\' && j + 1 < n) {
          val += src[j] + src[j + 1]
          j += 2
        } else {
          val += src[j]
          j++
        }
      }
      out.push(quote + val + (j < n ? quote : ''))
      i = j + 1
      continue
    }
    let j = i
    let val = ''
    while (j < n) {
      const ch = src[j]
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === ';' || ch === '#' || ch === '"' || ch === "'") break
      val += ch
      j++
    }
    if (val) out.push(val)
    i = j
  }
  return out
}
