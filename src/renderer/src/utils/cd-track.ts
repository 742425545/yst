/**
 * 终端目录跟踪（纯函数，可单测）：从用户在终端里敲的命令行判断是不是 cd、目标目录是什么，
 * 并把目标解析成绝对路径。只在客户端解析输入，不往服务器注入任何东西；
 * 拿不准的一律返回 null（不更新跟踪结果）——变量、通配符、`cd -`、`~user` 的真实值只有服务器知道。
 */

/**
 * 取命令行的第一个命令段（`cd /a && ls`、`cd /a; ls`、`cd /a | wc` 只看第一段，引号里的分隔符不算）
 */
export function firstSegment(line: string): string {
  let quote = ''
  let out = ''
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quote) {
      if (ch === quote && line[i - 1] !== '\\') quote = ''
      out += ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
      out += ch
    } else if (ch === ';' || ch === '|' || ch === '&') {
      break
    } else {
      out += ch
    }
  }
  return out.trim()
}

/**
 * 把命令段按空格切成参数（支持单双引号与反斜杠转义）。
 * 引号没闭合、或以反斜杠结尾（续行）时整行不可信，返回 null。
 */
function splitArgs(seg: string): string[] | null {
  const out: string[] = []
  let cur = ''
  let has = false
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i]
    if (ch === '\\') {
      if (i + 1 >= seg.length) return null
      cur += seg[++i]
      has = true
    } else if (ch === '"' || ch === "'") {
      const end = seg.indexOf(ch, i + 1)
      if (end < 0) return null
      cur += seg.slice(i + 1, end)
      has = true
      i = end
    } else if (ch === ' ' || ch === '\t') {
      if (has) {
        out.push(cur)
        cur = ''
        has = false
      }
    } else {
      cur += ch
      has = true
    }
  }
  if (has) out.push(cur)
  return out
}

/**
 * 解析一行命令：是 cd 且目标可确定时返回目标（空串 = 不带参数，回 home），否则 null。
 */
export function parseCd(line: string): string | null {
  const args = splitArgs(firstSegment(line))
  if (!args || !args.length) return null
  // 子 shell / 命令组里的 cd 只影响那个子环境
  if (/^[({]/.test(args[0])) return null
  while (args.length > 1 && (args[0] === 'builtin' || args[0] === 'command')) args.shift()
  if (args[0] !== 'cd') return null
  const rest = args.slice(1)
  while (rest[0] === '-L' || rest[0] === '-P') rest.shift()
  const literal = rest[0] === '--'
  if (literal) rest.shift()
  if (!rest.length) return '' // cd / cd -L：回 home
  if (rest.length > 1) return null // 多余参数：旧 bash 取第一个、新 bash 直接报错，不猜
  const t = rest[0]
  if (!t) return null // cd ""：shell 里是报错，目录不变
  if (!literal && t[0] === '-') return null // cd -：上一个目录只有服务器知道
  if (t[0] === '~' && t !== '~' && !t.startsWith('~/')) return null // ~user / ~+ / ~-
  if (/[$`*?\[\]{}<>]/.test(t)) return null // 变量、命令替换、通配符、花括号、重定向
  return t
}

/**
 * 把 cd 的目标解析成绝对路径。base 为终端当前所在目录（没记录时用 home），home 为登录用户的家目录。
 */
export function resolveCd(target: string, base: string, home: string): string | null {
  let p: string
  if (target === '' || target === '~') {
    p = home
  } else if (target.startsWith('~/')) {
    p = home + target.slice(1)
  } else if (target[0] === '~') {
    return null
  } else if (target[0] === '/') {
    p = target
  } else {
    p = base + '/' + target
  }
  return normalizeDir(p)
}

/**
 * 规范化目录：折叠重复斜杠、消解 `.` 与 `..`（按逻辑路径，等同 shell 默认的 cd -L）、去尾部斜杠。
 * 根目录再往上一级仍是根目录。
 */
export function normalizeDir(p: string): string {
  const out: string[] = []
  for (const seg of p.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') out.pop()
    else out.push(seg)
  }
  return '/' + out.join('/')
}

/**
 * 行缓冲：把终端按键输入还原成“已回车执行的命令行”。
 * - 回车/换行交出一行（粘贴多行文本会交出多行）
 * - bracketed paste 的包裹序列（ESC[200~ … ESC[201~）剥掉，内容照常入缓冲
 * - 退格删一个字符、Ctrl+U 清空本行
 * - 其它控制字符与转义序列（Tab 补全、方向键翻历史、Ctrl+C…）：本行作废——
 *   内容在服务器侧变了，客户端拿不到，宁可不跟踪也不能记错
 */
export class CdLineBuffer {
  private line = ''
  /** 上一个数据块在 CSI 转义序列中间被截断：后续字节跳到序列结束 */
  private inCsi = false

  /** 喂入一段输入，返回其中已回车的命令行 */
  feed(data: string): string[] {
    const done: string[] = []
    let i = 0
    while (i < data.length) {
      const code = data.charCodeAt(i)
      if (this.inCsi) {
        i++
        if (code >= 0x40 && code <= 0x7e) this.inCsi = false
        continue
      }
      if (code === 0x1b) {
        if (data.startsWith('\x1b[200~', i) || data.startsWith('\x1b[201~', i)) {
          i += 6
          continue
        }
        this.line = ''
        i = this.skipEscape(data, i)
        continue
      }
      i++
      if (code === 0x0d || code === 0x0a) {
        done.push(this.line)
        this.line = ''
        // 粘贴文本里的 CRLF 只算一次回车
        if (code === 0x0d && data.charCodeAt(i) === 0x0a) i++
      } else if (code === 0x7f || code === 0x08) {
        this.line = this.line.slice(0, -1)
      } else if (code === 0x15) {
        this.line = ''
      } else if (code >= 0x20) {
        this.line += data[i - 1]
      } else {
        this.line = ''
      }
    }
    return done
  }

  /** 会话重新开始：丢掉半截输入 */
  reset(): void {
    this.line = ''
    this.inCsi = false
  }

  /** 跳过 ESC 开头的转义序列并返回新的下标；CSI 序列在数据块末尾被截断时置 inCsi */
  private skipEscape(data: string, from: number): number {
    const next = data[from + 1]
    if (next !== '[') return from + (next === undefined ? 1 : 2)
    let i = from + 2
    // CSI：参数字节/中间字节之后是 0x40–0x7e 的终止字节
    while (i < data.length) {
      const c = data.charCodeAt(i++)
      if (c >= 0x40 && c <= 0x7e) return i
    }
    this.inCsi = true
    return i
  }
}

// ============ 模块级行缓冲注册表（跨组件重建/跨标签关闭共享生命周期） ============

const cwdBuffers = new Map<string, CdLineBuffer>()
const cwdBufferServers = new Map<string, string>()

/** 向某终端会话的行缓冲喂入输入，返回已回车的命令行 */
export function feedCwdBuffer(sessionId: string, serverId: string, data: string): string[] {
  let buf = cwdBuffers.get(sessionId)
  if (!buf) {
    buf = new CdLineBuffer()
    cwdBuffers.set(sessionId, buf)
  }
  if (serverId) cwdBufferServers.set(sessionId, serverId)
  return buf.feed(data)
}

/** 重置某会话的半截输入（shell 重开/重连后） */
export function resetCwdBuffer(sessionId: string): void {
  cwdBuffers.get(sessionId)?.reset()
}

/** 终端关闭时删除缓冲，避免模块级 Map 泄漏 */
export function deleteCwdBuffer(sessionId: string): void {
  cwdBuffers.delete(sessionId)
  cwdBufferServers.delete(sessionId)
}

/** 服务器重连后重置其全部终端的半截输入（旧 shell 的半截命令不能与新输入拼接） */
export function resetCwdBuffersOfServer(serverId: string): void {
  for (const [sid, buf] of cwdBuffers) {
    if (cwdBufferServers.get(sid) === serverId) buf.reset()
  }
}
