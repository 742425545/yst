import { describe, expect, it } from 'vitest'
import { quoteNginxArg, tokenizeNginxArgs } from '../src/shared/nginx-quote'

describe('quoteNginxArg', () => {
  it('普通参数不加引号', () => {
    expect(quoteNginxArg('/var/www/html')).toBe('/var/www/html')
    expect(quoteNginxArg('$host')).toBe('$host')
  })

  it('含空白/结构符/引号/# 时加单引号并转义内部单引号', () => {
    expect(quoteNginxArg('a b')).toBe("'a b'")
    expect(quoteNginxArg('a;b')).toBe("'a;b'")
    expect(quoteNginxArg('a}b')).toBe("'a}b'")
    expect(quoteNginxArg("it's")).toBe("'it\\'s'")
    expect(quoteNginxArg('a#b')).toBe("'a#b'")
  })

  it('已带引号的参数保持原样', () => {
    expect(quoteNginxArg("'a b'")).toBe("'a b'")
    expect(quoteNginxArg('"a b"')).toBe('"a b"')
  })
})

describe('tokenizeNginxArgs', () => {
  it('保留引号字符串里的空格', () => {
    expect(tokenizeNginxArgs(`log_format main '$remote_addr - $request'`)).toEqual([
      'log_format',
      'main',
      "'$remote_addr - $request'"
    ])
  })

  it('支持双引号、转义与行注释', () => {
    expect(tokenizeNginxArgs('add_header X-Test "a \\" b"; # tail')).toEqual(['add_header', 'X-Test', '"a \\" b"'])
  })

  it('空输入/仅注释返回空数组', () => {
    expect(tokenizeNginxArgs('  # hello')).toEqual([])
    expect(tokenizeNginxArgs('')).toEqual([])
  })
})
