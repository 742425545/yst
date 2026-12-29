import { describe, expect, it } from 'vitest'
import {
  base64Codec,
  cronNext,
  genPassword,
  jsonFormat,
  lineDiff,
  tsConvert,
  urlCodec,
  type PasswordOptions
} from '../src/renderer/src/utils/toolbox'

describe('tsConvert 时间戳转换', () => {
  it('10 位秒级 / 13 位毫秒级', () => {
    const r = tsConvert('1765872000')
    expect(r?.sec).toBe('1765872000')
    expect(r?.ms).toBe('1765872000000')
    expect(r?.utc).toBe('2025-12-16 08:00:00')
  })
  it('带时区日期字符串输入', () => {
    expect(tsConvert('2025-06-01T12:00:00+08:00')?.sec).toBe('1748750400')
  })
  it('乱输入返回 null（其它位数的纯数字不当时间戳猜）', () => {
    expect(tsConvert('')).toBeNull()
    expect(tsConvert('abc')).toBeNull()
    expect(tsConvert('12345')).toBeNull()
  })
})

describe('jsonFormat', () => {
  it('美化与压缩', () => {
    expect(jsonFormat('{"a":1}', 'pretty').text).toBe('{\n  "a": 1\n}')
    expect(jsonFormat('{\n  "a": 1\n}', 'min').text).toBe('{"a":1}')
  })
  it('错误信息压成单行', () => {
    const r = jsonFormat('{\n  "a": }\n\n\n', 'pretty')
    expect(r.error).toBeTruthy()
    expect(r.error).not.toContain('\n')
  })
})

describe('urlCodec', () => {
  it('往返一致', () => {
    const enc = urlCodec('a b&c=1/d', 'encode').text
    expect(enc).toBe('a%20b%26c%3D1%2Fd')
    expect(urlCodec(enc, 'decode').text).toBe('a b&c=1/d')
  })
  it('非法输入报错', () => {
    expect(urlCodec('%zz', 'decode').error).toBeTruthy()
  })
})

describe('base64Codec（UTF-8 安全）', () => {
  it('中文往返', () => {
    const enc = base64Codec('运维终端', 'encode').text
    expect(enc).toBe('6L+Q57u057uI56uv')
    expect(base64Codec(enc, 'decode').text).toBe('运维终端')
  })
  it('非法输入报错', () => {
    expect(base64Codec('!!!', 'decode').error).toBeTruthy()
  })
})

describe('cronNext', () => {
  it('每 5 分钟的表达式给出递增时间', () => {
    const r = cronNext('*/5 * * * *')
    expect(r.error).toBe('')
    expect(r.times).toHaveLength(5)
    expect(new Date(r.times[0]).getTime()).toBeLessThanOrEqual(new Date(r.times[1]).getTime())
  })
  it('非法表达式报错', () => {
    expect(cronNext('99 * * * *').error).toBeTruthy()
  })
})

describe('genPassword', () => {
  const base: PasswordOptions = { length: 16, lower: true, upper: true, digits: true, symbols: true, excludeAmbiguous: false }
  it('长度与字符集遵循选项', () => {
    const p = genPassword(base)
    expect(p).toHaveLength(16)
    expect(genPassword({ ...base, length: 8 })).toHaveLength(8)
  })
  it('全关返回空串', () => {
    expect(genPassword({ ...base, lower: false, upper: false, digits: false, symbols: false })).toBe('')
  })
  it('排除易混字符后不含 0O1lI', () => {
    const p = genPassword({ ...base, excludeAmbiguous: true, length: 64 })
    expect(/[0O1lI|`'"]/.test(p)).toBe(false)
  })
})

describe('lineDiff 行级对比', () => {
  it('增删改识别', () => {
    const d = lineDiff('a\nb\nc', 'a\nx\nc\nd')
    expect(d).toEqual([
      { type: 'same', text: 'a' },
      { type: 'del', text: 'b' },
      { type: 'add', text: 'x' },
      { type: 'same', text: 'c' },
      { type: 'add', text: 'd' }
    ])
  })
  it('完全一致', () => {
    expect(lineDiff('a\nb', 'a\nb')).toEqual([
      { type: 'same', text: 'a' },
      { type: 'same', text: 'b' }
    ])
  })
})
