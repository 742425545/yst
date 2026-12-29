import { describe, expect, it } from 'vitest'
import { inspectToRunCommand } from '../src/main/services/docker-run-gen'

describe('inspectToRunCommand 边界还原', () => {
  it('IPv6 端口绑定加方括号，tcp 省略协议后缀', () => {
    const cmd = inspectToRunCommand({
      Name: '/web',
      Config: { Image: 'nginx:1.25' },
      HostConfig: {
        PortBindings: { '80/tcp': [{ HostIp: '::1', HostPort: '8080' }] }
      }
    })
    expect(cmd).toContain('-p [::1]:8080:80')
  })

  it('on-failure 保留最大重试次数', () => {
    const cmd = inspectToRunCommand({
      Name: '/job',
      Config: { Image: 'busybox' },
      HostConfig: { RestartPolicy: { Name: 'on-failure', MaximumRetryCount: 5 } }
    })
    expect(cmd).toContain('--restart on-failure:5')
  })

  it('Windows 盘符绑定与多选项挂载正确切分', () => {
    const cmd = inspectToRunCommand({
      Name: '/win',
      Config: { Image: 'nginx' },
      HostConfig: { Binds: ['C:\\data:/usr/share/nginx/html:ro,Z'] }
    })
    expect(cmd).toContain("-v 'C:\\data':'/usr/share/nginx/html':ro,Z")
  })
})
