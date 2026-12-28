import { describe, expect, it } from 'vitest'
import { parseAiSegments } from '../src/renderer/src/utils/ai-format'

describe('parseAiSegments 回答分段', () => {
  it('文本 + bash 代码块 + 文本', () => {
    const segs = parseAiSegments('原因是端口未监听。\n```bash\nss -lntp | grep 80\n```\n执行后重试。')
    expect(segs).toEqual([
      { type: 'text', content: '原因是端口未监听。\n' },
      { type: 'code', lang: 'bash', content: 'ss -lntp | grep 80' },
      { type: 'text', content: '\n执行后重试。' }
    ])
  })
  it('多个代码块', () => {
    const segs = parseAiSegments('```bash\nls\n```\n说明\n```sh\ndf -h\n```')
    expect(segs.filter((s) => s.type === 'code').map((s) => s.content)).toEqual(['ls', 'df -h'])
  })
  it('无代码块整段文本', () => {
    expect(parseAiSegments('纯文本回答')).toEqual([{ type: 'text', content: '纯文本回答' }])
  })
  it('未闭合代码块按代码处理', () => {
    const segs = parseAiSegments('看这里：\n```bash\nsystemctl restart nginx')
    expect(segs).toEqual([
      { type: 'text', content: '看这里：\n' },
      { type: 'code', lang: 'bash', content: 'systemctl restart nginx' }
    ])
  })
})
