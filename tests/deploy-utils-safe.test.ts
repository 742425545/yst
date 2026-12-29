import { describe, expect, it } from 'vitest'
import { LocalOutputDecoder, interpolateCommand, shellQuote } from '../src/shared/deploy-utils'

describe('interpolateCommand 占位符安全展开', () => {
  it('未加引号时自动 shellQuote，防空格/分号注入', () => {
    const out = interpolateCommand('docker cp {remoteFile} web:/app', { remoteFile: '/tmp/a; id;.jar' }, ['remoteFile'])
    expect(out).toBe(`docker cp ${shellQuote('/tmp/a; id;.jar')} web:/app`)
  })

  it("已在单引号内时只转义单引号", () => {
    const out = interpolateCommand("echo '{fileName}'", { fileName: "it's.txt" }, ['fileName'])
    expect(out).toBe("echo 'it'\\''s.txt'")
  })

  it('已在双引号内时转义双引号/反斜杠/$/反引号', () => {
    const out = interpolateCommand('echo "{fileName}"', { fileName: 'a"$b`c\\d' }, ['fileName'])
    expect(out).toBe('echo "a\\"\\$b\\`c\\\\d"')
  })

  it('非 shell 变量原样替换，未知占位符保留', () => {
    const out = interpolateCommand('echo {date} {missing}', { date: '20260101' }, ['remoteFile'])
    expect(out).toBe('echo 20260101 {missing}')
  })
})

describe('LocalOutputDecoder 跨块解码', () => {
  it('UTF-8 多字节字符被 chunk 边界截断时不乱码', () => {
    const bytes = new TextEncoder().encode('部署完成 🚀 中文')
    const dec = new LocalOutputDecoder()
    let out = ''
    for (let i = 0; i < bytes.length; i += 2) {
      out += dec.feed(bytes.subarray(i, i + 2))
    }
    out += dec.end()
    expect(out).toBe('部署完成 🚀 中文')
  })

  it('GBK 输出自动切换并按流式解码（含跨块字符）', () => {
    // GBK 编码的「中文」：D6 D0 CE C4
    const gbk = new Uint8Array([0xd6, 0xd0, 0xce, 0xc4])
    const dec = new LocalOutputDecoder()
    let out = ''
    for (const b of gbk) out += dec.feed(new Uint8Array([b]))
    out += dec.end()
    expect(out).toBe('中文')
  })

  it('非法 UTF-8 输入回退后不抛错', () => {
    const dec = new LocalOutputDecoder()
    expect(() => dec.feed(new Uint8Array([0xff, 0xfe, 0xfd]))).not.toThrow()
    expect(() => dec.end()).not.toThrow()
  })
})
