/** AI 回答分段：纯文本段与代码块段 */
export interface AiSegment {
  type: 'text' | 'code'
  content: string
  /** 代码块语言标记（```bash → bash） */
  lang?: string
}

/**
 * 把 AI 回答按 ``` 代码块拆成分段，用于渲染文本 + 给代码块挂"复制/插入终端"按钮。
 * 未闭合的代码块按普通代码处理到结尾。
 */
export function parseAiSegments(content: string): AiSegment[] {
  const segs: AiSegment[] = []
  const re = /```([^\n`]*)\n([\s\S]*?)```/g
  let last = 0
  for (const m of content.matchAll(re)) {
    const idx = m.index ?? 0
    if (idx > last) segs.push({ type: 'text', content: content.slice(last, idx) })
    segs.push({ type: 'code', lang: m[1].trim().toLowerCase(), content: m[2].replace(/\n$/, '') })
    last = idx + m[0].length
  }
  if (last < content.length) {
    const rest = content.slice(last)
    // 未闭合的 ``` 块（回答被截断等）：``` 前是文本，其后按代码展示
    const openIdx = rest.indexOf('```')
    if (openIdx < 0) {
      segs.push({ type: 'text', content: rest })
    } else {
      if (openIdx > 0) segs.push({ type: 'text', content: rest.slice(0, openIdx) })
      const tail = rest.slice(openIdx + 3)
      const nl = tail.indexOf('\n')
      const lang = (nl >= 0 ? tail.slice(0, nl) : tail).trim().toLowerCase()
      const code = (nl >= 0 ? tail.slice(nl + 1) : '').replace(/\n$/, '')
      segs.push({ type: 'code', lang, content: code })
    }
  }
  return segs.filter((s) => s.content.trim() || s.type === 'code')
}
