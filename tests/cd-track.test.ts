import { describe, expect, it } from 'vitest'
import { CdLineBuffer, firstSegment, normalizeDir, parseCd, resolveCd } from '../src/renderer/src/utils/cd-track'

describe('firstSegment 取首个命令段', () => {
  it('&& / ; / | 之后的部分不取', () => {
    expect(firstSegment('cd /a && ls -la')).toBe('cd /a')
    expect(firstSegment('cd /a;ls')).toBe('cd /a')
    expect(firstSegment('cd /a | wc')).toBe('cd /a')
  })
  it('引号里的分隔符不算', () => {
    expect(firstSegment('cd "/a;b" && ls')).toBe('cd "/a;b"')
  })
})

describe('parseCd 识别 cd 命令', () => {
  it('绝对 / 相对 / home', () => {
    expect(parseCd('cd /var/log')).toBe('/var/log')
    expect(parseCd('  cd app/logs  ')).toBe('app/logs')
    expect(parseCd('cd')).toBe('')
    expect(parseCd('cd ~')).toBe('~')
    expect(parseCd('cd ~/conf')).toBe('~/conf')
  })
  it('复合命令只看第一段', () => {
    expect(parseCd('cd /opt/app && ./restart.sh')).toBe('/opt/app')
    expect(parseCd('cd /opt/app; ls')).toBe('/opt/app')
    expect(parseCd('ls && cd /opt')).toBeNull()
  })
  it('引号与转义的空格', () => {
    expect(parseCd('cd "/data/my app"')).toBe('/data/my app')
    expect(parseCd("cd '/data/my app'")).toBe('/data/my app')
    expect(parseCd('cd /data/my\\ app')).toBe('/data/my app')
  })
  it('选项 -L / -P / --', () => {
    expect(parseCd('cd -P /opt')).toBe('/opt')
    expect(parseCd('cd -- -weird-dir')).toBe('-weird-dir')
    expect(parseCd('cd --')).toBe('')
  })
  it('拿不准的目标不跟踪', () => {
    expect(parseCd('cd $HOME/app')).toBeNull()
    expect(parseCd('cd `pwd`/x')).toBeNull()
    expect(parseCd('cd /var/*')).toBeNull()
    expect(parseCd('cd -')).toBeNull()
    expect(parseCd('cd ~user')).toBeNull()
    expect(parseCd('cd /a /b')).toBeNull()
    expect(parseCd('cd ""')).toBeNull()
    expect(parseCd('cd "/unclosed')).toBeNull()
  })
  it('不是 cd 的行', () => {
    expect(parseCd('ls -la')).toBeNull()
    expect(parseCd('echo cd /opt')).toBeNull()
    expect(parseCd('(cd /opt; ls)')).toBeNull()
    expect(parseCd('sudo -i')).toBeNull()
    expect(parseCd('')).toBeNull()
  })
})

describe('resolveCd 解析成绝对路径', () => {
  it('绝对路径原样（规范化）', () => {
    expect(resolveCd('/var/log//', '/root', '/root')).toBe('/var/log')
  })
  it('相对路径以终端当前目录为基准', () => {
    expect(resolveCd('logs', '/opt/app', '/root')).toBe('/opt/app/logs')
    expect(resolveCd('../web', '/data/app', '/root')).toBe('/data/web')
    expect(resolveCd('conf', '/', '/root')).toBe('/conf')
  })
  it('~ 展开', () => {
    expect(resolveCd('', '/opt', '/home/ops')).toBe('/home/ops')
    expect(resolveCd('~', '/opt', '/home/ops')).toBe('/home/ops')
    expect(resolveCd('~/conf', '/opt', '/home/ops')).toBe('/home/ops/conf')
  })
  it('~user 追不到', () => {
    expect(resolveCd('~ubuntu', '/opt', '/home/ops')).toBeNull()
  })
  it('解析 + 求解串起来', () => {
    const target = parseCd('cd ../web && npm run build')
    expect(target).toBe('../web')
    expect(resolveCd(target!, '/data/app', '/root')).toBe('/data/web')
  })
})

describe('normalizeDir 规范化', () => {
  it('折叠 ./ ../ 与重复斜杠', () => {
    expect(normalizeDir('/a/./b/../c//')).toBe('/a/c')
    expect(normalizeDir('/../../')).toBe('/')
    expect(normalizeDir('')).toBe('/')
    expect(normalizeDir('//')).toBe('/')
  })
})

describe('CdLineBuffer 行缓冲', () => {
  it('逐字输入 + 回车交出一行', () => {
    const b = new CdLineBuffer()
    expect(b.feed('cd /opt')).toEqual([])
    expect(b.feed('/app\r')).toEqual(['cd /opt/app'])
  })
  it('退格修正 / Ctrl+U 清行', () => {
    const b = new CdLineBuffer()
    expect(b.feed('cd /optt\x7f\r')).toEqual(['cd /opt'])
    expect(b.feed('cd /x\x15cd /y\r')).toEqual(['cd /y'])
  })
  it('bracketed paste：剥掉包裹序列', () => {
    const b = new CdLineBuffer()
    expect(b.feed('\x1b[200~cd /var/log\x1b[201~')).toEqual([])
    expect(b.feed('\r')).toEqual(['cd /var/log'])
  })
  it('粘贴多行文本交出多行（CRLF 只算一次回车）', () => {
    const b = new CdLineBuffer()
    expect(b.feed('\x1b[200~ls\r\ncd /opt\r\n\x1b[201~')).toEqual(['ls', 'cd /opt'])
  })
  it('Tab 补全 / 方向键 / Ctrl+C：本行作废', () => {
    expect(new CdLineBuffer().feed('cd /op\t\r')).toEqual([''])
    expect(new CdLineBuffer().feed('cd /opt\x1b[A\r')).toEqual([''])
    expect(new CdLineBuffer().feed('cd /opt\x03\r')).toEqual([''])
  })
  it('转义序列跨数据块截断也不误记', () => {
    const b = new CdLineBuffer()
    expect(b.feed('cd /op\x1b[')).toEqual([])
    expect(b.feed('A\r')).toEqual([''])
  })
  it('Alt 组合键（ESC+字符）同样作废', () => {
    expect(new CdLineBuffer().feed('cd /opt\x1bb\r')).toEqual([''])
  })
  it('reset 丢掉半截输入', () => {
    const b = new CdLineBuffer()
    b.feed('cd /op')
    b.reset()
    expect(b.feed('t\r')).toEqual(['t'])
  })
})
