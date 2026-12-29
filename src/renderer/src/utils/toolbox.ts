/**
 * 运维小工具箱的纯函数层：时间戳 / JSON / URL / Base64 / Cron / 密码 / Diff。
 * 全部本地运算，不经主进程、不出网；组件只做交互壳，逻辑在这里便于单测。
 */
import { parseExpression } from 'cron-parser'

// ============ 时间戳转换 ============

/** 时间戳转换结果 */
export interface TsResult {
  /** 本地时区可读时间 */
  local: string
  /** UTC 可读时间 */
  utc: string
  /** 秒级时间戳 */
  sec: string
  /** 毫秒级时间戳 */
  ms: string
}

/**
 * 智能识别输入并转换：纯数字（10 位=秒 / 13 位=毫秒，其它位数不认）或任意 Date 可解析的日期串。
 * 无法识别返回 null（调用方提示）。
 */
export function tsConvert(input: string): TsResult | null {
  const s = input.trim()
  if (!s) return null
  let date: Date | null = null
  if (/^\d+$/.test(s)) {
    if (/^\d{10}$/.test(s)) date = new Date(Number(s) * 1000)
    else if (/^\d{13}$/.test(s)) date = new Date(Number(s))
  } else {
    const t = Date.parse(s)
    if (!Number.isNaN(t)) date = new Date(t)
  }
  if (!date || Number.isNaN(date.getTime())) return null
  return {
    local: date.toLocaleString('sv-CH') + ` (UTC${offsetOf(date)})`,
    utc: date.toISOString().replace('T', ' ').slice(0, 19),
    sec: String(Math.floor(date.getTime() / 1000)),
    ms: String(date.getTime())
  }
}

/** 本地时区偏移（如 +08:00） */
function offsetOf(d: Date): string {
  const off = -d.getTimezoneOffset()
  const sign = off >= 0 ? '+' : '-'
  const abs = Math.abs(off)
  return `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`
}

// ============ JSON 处理 ============

/** JSON 处理结果：成功给文本，失败给清洗过的中文错误（V8 新版错误信息会内嵌整段原文，压成一行截断） */
export function jsonFormat(src: string, mode: 'pretty' | 'min'): { text: string; error: string } {
  try {
    const obj: unknown = JSON.parse(src)
    return { text: mode === 'pretty' ? JSON.stringify(obj, null, 2) : JSON.stringify(obj), error: '' }
  } catch (e) {
    return { text: '', error: String(e instanceof Error ? e.message : e).replace(/\s+/g, ' ').slice(0, 160) }
  }
}

// ============ URL 编解码 ============

export function urlCodec(src: string, mode: 'encode' | 'decode'): { text: string; error: string } {
  try {
    return { text: mode === 'encode' ? encodeURIComponent(src) : decodeURIComponent(src), error: '' }
  } catch {
    return { text: '', error: mode === 'decode' ? '不是合法的 URL 编码文本' : '编码失败' }
  }
}

// ============ Base64（UTF-8 安全） ============

export function base64Codec(src: string, mode: 'encode' | 'decode'): { text: string; error: string } {
  try {
    if (mode === 'encode') {
      // TextEncoder 处理多字节字符（btoa 直接编码字符串遇到中文会炸）
      const bytes = new TextEncoder().encode(src)
      // 分块拼接二进制串，避免 String.fromCharCode(...大数组) 触发调用栈溢出
      let binary = ''
      const CHUNK = 0x8000
      for (let i = 0; i < bytes.length; i += CHUNK) {
        binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
      }
      return { text: btoa(binary), error: '' }
    }
    const bytes = Uint8Array.from(atob(src.trim()), (c) => c.charCodeAt(0))
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), error: '' }
  } catch {
    return { text: '', error: mode === 'decode' ? '不是合法的 Base64 或不是 UTF-8 文本' : '编码失败' }
  }
}

// ============ Cron 表达式 ============

/** 解析 cron 表达式并给出接下来 count 个执行时间（本地时区） */
export function cronNext(expr: string, count = 5): { times: string[]; error: string } {
  try {
    const it = parseExpression(expr.trim())
    const times: string[] = []
    for (let i = 0; i < count; i++) {
      const d = it.next().toDate()
      times.push(d.toLocaleString('sv-CH').replace(' ', ' '))
    }
    return { times, error: '' }
  } catch (e) {
    return { times: [], error: `表达式不合法：${String(e instanceof Error ? e.message : e).split('\n')[0]}` }
  }
}

// ============ 密码生成 ============

/** 密码生成选项 */
export interface PasswordOptions {
  length: number
  lower: boolean
  upper: boolean
  digits: boolean
  symbols: boolean
  /** 排除易混字符（0O1lI|`' 等） */
  excludeAmbiguous: boolean
}

/**
 * 用 crypto.getRandomValues 生成随机密码。
 * 用 32 位无符号随机数对字符集长度取模存在微小偏差，密码学上无影响（不是密钥派生）。
 */
export function genPassword(opts: PasswordOptions): string {
  const AMBIG = '0O1lI|`\'"';
  let charset =
    (opts.lower ? 'abcdefghijklmnopqrstuvwxyz' : '') +
    (opts.upper ? 'ABCDEFGHIJKLMNOPQRSTUVWXYZ' : '') +
    (opts.digits ? '0123456789' : '') +
    (opts.symbols ? '!@#$%^&*()-_=+[]{};:,.?/~' : '')
  if (opts.excludeAmbiguous) charset = [...charset].filter((c) => !AMBIG.includes(c)).join('')
  if (!charset) return ''
  const rand = new Uint32Array(opts.length)
  crypto.getRandomValues(rand)
  return [...rand].map((r) => charset[r % charset.length]).join('')
}

// ============ 文本 Diff（行级） ============

/** 一行对比结果 */
export interface DiffLine {
  type: 'same' | 'add' | 'del'
  text: string
}

/**
 * 行级 LCS 对比。超长输入（>1500 行）直接退化为"整段替换"，避免 O(n*m) 卡 UI。
 */
export function lineDiff(aSrc: string, bSrc: string): DiffLine[] {
  const a = aSrc.split('\n')
  const b = bSrc.split('\n')
  if (a.length > 1500 || b.length > 1500) {
    return [...a.map((t) => ({ type: 'del', text: t }) as DiffLine), ...b.map((t) => ({ type: 'add', text: t }) as DiffLine)]
  }
  // LCS 长度矩阵（全量保留，回溯差异路径要用；1500 行上限已控住内存）
  const n = a.length
  const m = b.length
  let prev = new Array<number>(m + 1).fill(0)
  const rows: number[][] = [prev]
  for (let i = 1; i <= n; i++) {
    const cur = new Array<number>(m + 1).fill(0)
    for (let j = 1; j <= m; j++) {
      cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1])
    }
    rows.push(cur)
    prev = cur
  }
  // 回溯出差异路径
  const out: DiffLine[] = []
  let i = n
  let j = m
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && a[i - 1] === b[j - 1]) {
      out.push({ type: 'same', text: a[i - 1] })
      i--
      j--
    } else if (j > 0 && (i === 0 || rows[i][j - 1] >= rows[i - 1][j])) {
      out.push({ type: 'add', text: b[j - 1] })
      j--
    } else {
      out.push({ type: 'del', text: a[i - 1] })
      i--
    }
  }
  return out.reverse()
}
