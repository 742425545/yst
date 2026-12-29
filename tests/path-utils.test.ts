import { describe, expect, it } from 'vitest'
import { parentDir, resolveExistingPath } from '../src/shared/path-utils'

describe('parentDir 取所在目录', () => {
  it('兼容 Windows 与 POSIX 分隔符', () => {
    expect(parentDir('D:\\packages\\app-1.0.zip')).toBe('D:\\packages')
    expect(parentDir('/opt/pkg/app.tar.gz')).toBe('/opt/pkg')
  })

  it('根目录返回自身', () => {
    expect(parentDir('D:\\app.zip')).toBe('D:\\')
    expect(parentDir('D:\\')).toBe('D:\\')
    expect(parentDir('/app.zip')).toBe('/')
    expect(parentDir('/')).toBe('/')
  })

  it('无分隔符的相对名返回当前目录占位', () => {
    expect(parentDir('app.zip')).toBe('.')
  })
})

describe('resolveExistingPath 目录失效回退', () => {
  const exists = (p: string): boolean => p === 'D:\\' || p === 'D:\\packages'

  it('路径存在时原样返回', () => {
    expect(resolveExistingPath('D:\\packages', exists)).toBe('D:\\packages')
  })

  it('目录不存在时逐级向上回退到最近存在的父目录', () => {
    expect(resolveExistingPath('D:\\packages\\2026\\dist', exists)).toBe('D:\\packages')
  })

  it('一路到盘符根都不存在时返回 undefined，交还系统默认位置', () => {
    expect(resolveExistingPath('E:\\a\\b', exists)).toBeUndefined()
  })

  it('空路径返回 undefined', () => {
    expect(resolveExistingPath(undefined, exists)).toBeUndefined()
  })
})
