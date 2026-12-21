import { describe, expect, it } from 'vitest'
import { inspectToRunCommand, type InspectJson } from '../src/main/services/docker-run-gen'

/** 典型 web 容器：端口 + 绑定挂载 + env + 重启策略 */
const WEB: InspectJson = {
  Name: '/nginx-proxy',
  Config: {
    Image: 'nginx:1.25',
    Env: ['NGINX_WORKERS=4', 'TZ=Asia/Shanghai', 'PASS=abc def'],
    Cmd: ['nginx', '-g', 'daemon off;'],
    Entrypoint: null
  },
  HostConfig: {
    PortBindings: {
      '80/tcp': [{ HostIp: '0.0.0.0', HostPort: '80' }],
      '443/tcp': [{ HostIp: '127.0.0.1', HostPort: '8443' }]
    },
    Binds: ['/data/nginx/conf.d:/etc/nginx/conf.d:ro'],
    RestartPolicy: { Name: 'unless-stopped' },
    NetworkMode: 'default'
  }
}

describe('inspectToRunCommand', () => {
  it('还原 name/restart/端口/挂载/env', () => {
    const cmd = inspectToRunCommand(WEB)
    expect(cmd).toContain(`--name 'nginx-proxy'`)
    expect(cmd).toContain('--restart unless-stopped')
    expect(cmd).toContain('-p 80:80')
    // 限定地址保留
    expect(cmd).toContain('-p 127.0.0.1:8443:443')
    // 挂载：源/目标分别加引号，只读标志在末尾
    expect(cmd).toContain(`-v '/data/nginx/conf.d':'/etc/nginx/conf.d':ro`)
    // env 全量保留，含空格的值整体单引号包裹
    expect(cmd).toContain(`-e 'NGINX_WORKERS=4'`)
    expect(cmd).toContain(`-e 'PASS=abc def'`)
    // 镜像与启动命令（裸词不加引号，含空格的加）
    expect(cmd).toContain(`nginx:1.25 nginx -g 'daemon off;'`)
    // default 网络省略
    expect(cmd).not.toContain('--network')
  })

  it('最小容器：只有名字和镜像', () => {
    const cmd = inspectToRunCommand({ Name: '/box', Config: { Image: 'alpine' } })
    expect(cmd).toBe(`docker run -d --name 'box' alpine`)
  })

  it('entrypoint 与 cmd 拼接；restart=no 省略', () => {
    const cmd = inspectToRunCommand({
      Name: '/app',
      Config: { Image: 'app:1', Cmd: ['--port', '8080'], Entrypoint: ['/app/bin'] },
      HostConfig: { RestartPolicy: { Name: 'no' } }
    })
    expect(cmd).toContain(`app:1 /app/bin --port 8080`)
    expect(cmd).not.toContain('--restart')
  })

  it('值内单引号正确转义', () => {
    const cmd = inspectToRunCommand({
      Name: "/it's",
      Config: { Image: 'alpine', Env: ["K=it's"] }
    })
    expect(cmd).toContain(`--name 'it'\\''s'`)
    expect(cmd).toContain(`-e 'K=it'\\''s'`)
  })

  it('network 非 default 时保留', () => {
    const cmd = inspectToRunCommand({
      Name: '/x',
      Config: { Image: 'a' },
      HostConfig: { NetworkMode: 'web-stack_default' }
    })
    expect(cmd).toContain('--network web-stack_default')
  })
})
