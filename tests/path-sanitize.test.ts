import { describe, expect, it } from 'vitest'
import { parentDir, resolveExistingPath, sanitizeDownloadName } from '../src/shared/path-utils'

describe('sanitizeDownloadName 防路径穿越', () => {
  it('正常文件名原样保留（含中文与内部空格）', () => {
    expect(sanitizeDownloadName('hello.txt')).toBe('hello.txt')
    expect(sanitizeDownloadName('我的 文档.pdf')).toBe('我的 文档.pdf')
  })

  it('拒绝 Windows 非法字符与路径分隔符', () => {
    for (const bad of ['../evil', '..\\..\\evil.bat', 'a/b', 'a\\b', 'C:evil', 'a*b', 'a?b', 'a|b', 'a<b', 'a>b', 'a"b']) {
      expect(sanitizeDownloadName(bad)).toBeNull()
    }
  })

  it('拒绝 . / .. / 控制字符 / 保留设备名 / 结尾点空格 / 超长名', () => {
    expect(sanitizeDownloadName('')).toBeNull()
    expect(sanitizeDownloadName('.')).toBeNull()
    expect(sanitizeDownloadName('..')).toBeNull()
    expect(sanitizeDownloadName('a\u0000b')).toBeNull()
    expect(sanitizeDownloadName('CON')).toBeNull()
    expect(sanitizeDownloadName('nul.txt')).toBeNull()
    expect(sanitizeDownloadName('COM1')).toBeNull()
    expect(sanitizeDownloadName('name.')).toBeNull()
    expect(sanitizeDownloadName('name ')).toBeNull()
    expect(sanitizeDownloadName('a'.repeat(201))).toBeNull()
  })
})

describe('parentDir UNC 与根路径', () => {
  it('UNC 共享根返回自身，不再退化为本机盘符根', () => {
    expect(parentDir('\\\\server\\share')).toBe('\\\\server\\share')
    expect(parentDir('\\\\server\\share\\dir')).toBe('\\\\server\\share')
    expect(parentDir('\\\\server')).toBe('\\\\server')
  })

  it('不存在的 UNC 路径不会回退到本机盘符根', () => {
    const exists = (p: string): boolean => p === '\\'
    expect(resolveExistingPath('\\\\server\\share\\missing', exists)).toBeUndefined()
  })
})
