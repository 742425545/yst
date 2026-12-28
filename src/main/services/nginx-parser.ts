/**
 * nginx 配置解析器 / 序列化器（纯函数，无外部依赖）。
 *
 * 语法模型：文件 = 指令列表；指令 = `name arg... ;` 或 `name arg... { 子指令 }`。
 * 保真策略：
 * - 注释（# 开头整行）挂在「下一条指令」之前原样保留；
 * - 不认识的指令/参数不做任何解释，原样保存于 AST；
 * - 解析失败（语法不符合预期）时抛错，由调用方降级为文本编辑模式。
 */

/** 一条 nginx 指令（块指令带 block） */
export interface NgxDirective {
  /** 指令名（如 server / location / proxy_pass） */
  name: string
  /** 参数（location 的匹配符与正则也算参数，如 ['~*', '\\.php$']） */
  args: string[]
  /** 块内容（server/location/http/upstream 等） */
  block?: NgxDirective[]
  /** 指令上方的整行注释（原样保留，含 #） */
  commentsBefore?: string[]
}

// ============ 词法 ============

interface Token {
  type: 'word' | 'punct' | 'comment'
  value: string
}

/** 分词：支持引号字符串、# 注释、{ } ; 结构符 */
function tokenize(src: string): Token[] {
  const tokens: Token[] = []
  let i = 0
  const n = src.length
  while (i < n) {
    const c = src[i]
    if (c === ' ' || c === '\t' || c === '\r' || c === '\n') {
      i++
      continue
    }
    if (c === '#') {
      let j = i + 1
      while (j < n && src[j] !== '\n') j++
      tokens.push({ type: 'comment', value: src.slice(i, j).replace(/\r$/, '') })
      i = j
      continue
    }
    if (c === '{' || c === '}' || c === ';') {
      tokens.push({ type: 'punct', value: c })
      i++
      continue
    }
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
      if (j >= n) throw new Error('字符串未闭合（缺少 ' + quote + '）')
      tokens.push({ type: 'word', value: quote + val + quote })
      i = j + 1
      continue
    }
    // 裸词：到空白/结构符/注释起始/引号为止
    let j = i
    let val = ''
    while (j < n) {
      const ch = src[j]
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '{' || ch === '}' || ch === ';' || ch === '#') break
      if (ch === '"' || ch === "'") break
      val += ch
      j++
    }
    tokens.push({ type: 'word', value: val })
    i = j
  }
  return tokens
}

// ============ 解析 ============

/** 解析配置文本为指令树；语法异常时抛错（调用方降级文本模式） */
export function parseNgx(src: string): NgxDirective[] {
  const tokens = tokenize(src)
  let pos = 0

  /** 收集接下来指令前的注释 */
  const takeComments = (): string[] | undefined => {
    const comments: string[] = []
    while (pos < tokens.length && tokens[pos].type === 'comment') {
      comments.push(tokens[pos].value)
      pos++
    }
    return comments.length ? comments : undefined
  }

  const parseBlock = (topLevel: boolean): NgxDirective[] => {
    const out: NgxDirective[] = []
    for (;;) {
      const comments = takeComments()
      if (pos >= tokens.length) {
        if (comments) out.push({ name: '#tail', args: [], commentsBefore: comments })
        if (!topLevel) throw new Error('块未闭合（缺少 }）')
        return out
      }
      const t = tokens[pos]
      if (t.type === 'punct') {
        if (t.value === '}') {
          if (comments) out.push({ name: '#tail', args: [], commentsBefore: comments })
          if (topLevel) throw new Error('多余的 }')
          pos++
          return out
        }
        if (t.value === ';') {
          pos++ // 容忍空语句
          continue
        }
        throw new Error('意外的符号 ' + t.value)
      }
      // 指令头
      pos++
      const d: NgxDirective = { name: t.value, args: [], commentsBefore: comments }
      let closed = false
      while (pos < tokens.length && tokens[pos].type === 'word') {
        d.args.push(tokens[pos].value)
        pos++
      }
      if (pos < tokens.length && tokens[pos].type === 'punct') {
        if (tokens[pos].value === ';') {
          pos++
          closed = true
        } else if (tokens[pos].value === '{') {
          pos++
          d.block = parseBlock(false)
          closed = true
        }
      }
      if (!closed) throw new Error(`指令 ${d.name} 缺少结尾（; 或 {）`)
      out.push(d)
    }
  }

  return parseBlock(true)
}

// ============ 序列化 ============

/** 参数是否需要加引号（含空白或结构符时） */
function quoteArg(arg: string): string {
  // 已带引号的参数（解析时保留了原引号）直接返回
  if ((arg.startsWith('"') && arg.endsWith('"')) || (arg.startsWith("'") && arg.endsWith("'"))) return arg
  if (/[\s{};'"]/.test(arg)) return `'` + arg.replace(/'/g, `\\'`) + `'`
  return arg
}

/** 指令树序列化为配置文本（4 空格缩进） */
export function serializeNgx(directives: NgxDirective[], indent = 0): string {
  const pad = '    '.repeat(indent)
  const lines: string[] = []
  for (const d of directives) {
    if (d.commentsBefore) for (const c of d.commentsBefore) lines.push(pad + c)
    if (d.name === '#tail') continue
    const head = [d.name, ...d.args.map(quoteArg)].join(' ')
    if (d.block) {
      lines.push(pad + head + ' {')
      lines.push(serializeNgx(d.block, indent + 1))
      lines.push(pad + '}')
    } else {
      lines.push(pad + head + ';')
    }
  }
  return lines.join('\n')
}

// ============ 常用查询/修改辅助（供服务层与渲染层使用） ============

/** 找出全部 server 块（含所在文件无关的通用遍历） */
export function findServers(directives: NgxDirective[]): NgxDirective[] {
  return directives.filter((d) => d.name === 'server' && d.block)
}

/** 找出全部 upstream 块 */
export function findUpstreams(directives: NgxDirective[]): NgxDirective[] {
  return directives.filter((d) => d.name === 'upstream' && d.block)
}

/** server/location 块内取单值指令的值（如 listen / server_name / proxy_pass） */
export function getArg(directives: NgxDirective[] | undefined, name: string): string | undefined {
  const d = directives?.find((x) => x.name === name && !x.block)
  return d?.args[0]
}

/** 块内设置单值指令（存在则改，不存在则插入） */
export function setArg(directives: NgxDirective[], name: string, ...args: string[]): void {
  const d = directives.find((x) => x.name === name && !x.block)
  if (d) d.args = args
  else directives.push({ name, args })
}

/** 块内删除指令 */
export function removeDirective(directives: NgxDirective[], name: string): void {
  const i = directives.findIndex((x) => x.name === name && !x.block)
  if (i >= 0) directives.splice(i, 1)
}
