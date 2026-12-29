import { describe, expect, it } from 'vitest'
import { findServers, findUpstreams, getArg, parseNgx, serializeNgx, setArg } from '../src/main/services/nginx-parser'

/** 典型的多文件 conf.d 结构样例 */
const SAMPLE = `# API 网关
upstream backend_api {
    server 10.0.0.11:8080 weight=1 max_fails=2 fail_timeout=10s;
    server 10.0.0.12:8080;
    server 10.0.0.13:8080 down;
}

server {
    listen 80;
    server_name api.example.com;
    # 强制跳转 https
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl;
    server_name api.example.com;
    ssl_certificate /etc/letsencrypt/live/api/fullchain.pem;

    location / {
        proxy_pass http://backend_api;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_read_timeout 60s;
    }

    location ~* \\.(jpg|png)$ {
        root /var/www/static;
        expires 30d;
    }
}
`

/** 含引号参数（log_format 正则串）与 lua 风格长字符串 */
const QUOTED = `log_format main '$remote_addr - [$time_local] "$request"';
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}
`

describe('nginx 解析器', () => {
  it('解析基础结构：upstream/server/location 层级', () => {
    const ast = parseNgx(SAMPLE)
    expect(ast).toHaveLength(3)
    const ups = findUpstreams(ast)
    expect(ups).toHaveLength(1)
    expect(ups[0].args[0]).toBe('backend_api')
    expect(ups[0].block).toHaveLength(3)
    const servers = findServers(ast)
    expect(servers).toHaveLength(2)
    const ssl = servers[1]
    expect(getArg(ssl.block, 'listen')).toBe('443')
    expect(getArg(ssl.block, 'server_name')).toBe('api.example.com')
    const locations = ssl.block!.filter((d) => d.name === 'location')
    expect(locations).toHaveLength(2)
    expect(locations[1].args[0]).toBe('~*')
  })

  it('注释保留：指令前的注释挂在指令上，序列化后原样输出', () => {
    const ast = parseNgx(SAMPLE)
    const ups = findUpstreams(ast)[0]
    expect(ups.commentsBefore?.[0]).toBe('# API 网关')
    const http = findServers(ast)[0]
    const ret = http.block!.find((d) => d.name === 'return')
    expect(ret?.commentsBefore?.[0]).toBe('# 强制跳转 https')
  })

  it('引号参数：log_format/map 的字符串原样往返', () => {
    const ast = parseNgx(QUOTED)
    const text = serializeNgx(ast)
    const ast2 = parseNgx(text)
    expect(ast2).toEqual(ast)
  })

  it('往返保真：解析→序列化→解析 AST 等价（语义+注释不丢）', () => {
    const ast = parseNgx(SAMPLE)
    const text = serializeNgx(ast)
    const ast2 = parseNgx(text)
    expect(ast2).toEqual(ast)
  })

  it('未识别指令原样保留（自定义指令不丢）', () => {
    const src = `server {
    listen 80;
    some_custom_directive foo bar;
    another_weird "quoted arg";
}
`
    const ast = parseNgx(src)
    const text = serializeNgx(ast)
    expect(text).toContain('some_custom_directive foo bar;')
    expect(text).toContain('another_weird "quoted arg";')
    expect(parseNgx(text)).toEqual(ast)
  })

  it('语法错误抛错（供降级文本模式）', () => {
    expect(() => parseNgx('server { listen 80;')).toThrow(/未闭合/)
    expect(() => parseNgx('}')).toThrow(/多余的/)
    expect(() => parseNgx('listen')).toThrow(/缺少结尾/)
  })

  it('setArg 增改指令', () => {
    const ast = parseNgx(SAMPLE)
    const loc = findServers(ast)[1].block!.find((d) => d.name === 'location')!
    setArg(loc.block!, 'proxy_read_timeout', '120s')
    expect(getArg(loc.block, 'proxy_read_timeout')).toBe('120s')
    setArg(loc.block!, 'client_max_body_size', '20m')
    expect(getArg(loc.block, 'client_max_body_size')).toBe('20m')
    // 序列化包含新指令
    const text = serializeNgx(ast)
    expect(text).toContain('client_max_body_size 20m;')
  })
})
