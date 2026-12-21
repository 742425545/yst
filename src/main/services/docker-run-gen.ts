/**
 * docker inspect JSON -> docker run 命令还原（纯函数，可单测）。
 * 覆盖常用项：name/端口/挂载/env/restart/network/entrypoint/cmd；
 * links、网络别名等冷门项不还原（业界工具 runlike 同样受限）。
 */

/** inspect JSON 中用到的字段（宽松结构） */
export interface InspectJson {
  Name?: string
  Config?: {
    Image?: string
    Env?: string[]
    Cmd?: string[] | null
    Entrypoint?: string[] | null
    WorkingDir?: string
    Labels?: Record<string, string>
  }
  HostConfig?: {
    PortBindings?: Record<string, Array<{ HostIp?: string; HostPort?: string }>>
    Binds?: string[]
    RestartPolicy?: { Name?: string }
    NetworkMode?: string
    ExtraHosts?: string[]
    Privileged?: boolean
  }
}

/** shell 单引号转义：值放进 '...' 里，内部单引号变 '\'' */
function shQuote(v: string): string {
  return `'${v.replace(/'/g, `'\\''`)}'`
}

/** 仅在含空白/引号等特殊字符时加引号（输出更像人写的命令） */
function quoteIfNeeded(s: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : shQuote(s)
}

/**
 * 还原 docker run 命令（-d 后台模式）。
 * 数组型字段（entrypoint/cmd）元素含空白时整体加引号。
 */
export function inspectToRunCommand(insp: InspectJson): string {
  const cfg = insp.Config ?? {}
  const hc = insp.HostConfig ?? {}
  const args: string[] = ['docker', 'run', '-d']

  const name = (insp.Name ?? '').replace(/^\//, '')
  if (name) args.push(`--name ${shQuote(name)}`)

  // 重启策略（no 是默认，省略）
  const restart = hc.RestartPolicy?.Name
  if (restart && restart !== 'no') args.push(`--restart ${restart}`)

  // 端口绑定："80/tcp": [{HostIp:"0.0.0.0",HostPort:"80"}]
  const bindings = hc.PortBindings ?? {}
  for (const [cport, hosts] of Object.entries(bindings)) {
    for (const h of hosts ?? []) {
      if (!h.HostPort) continue
      // 0.0.0.0 前缀省略（-p 80:80 更通用）；限定地址则保留
      const prefix = h.HostIp && h.HostIp !== '0.0.0.0' ? `${h.HostIp}:` : ''
      args.push(`-p ${prefix}${h.HostPort}:${cport.replace('/tcp', '').replace('/udp', '/udp')}`)
    }
  }

  // 挂载（绑定挂载在 Binds；命名卷也在 Binds 里以 "vol:/dst" 形式出现）
  for (const b of hc.Binds ?? []) {
    const parts = b.split(':')
    if (parts.length < 2) continue
    // 只读标志挪到末尾（docker run -v src:dst:ro）
    args.push(`-v ${shQuote(parts[0])}:${shQuote(parts[1])}${parts[2] ? `:${parts[2]}` : ''}`)
  }

  // 环境变量（全量保留，保真优先）
  for (const e of cfg.Env ?? []) {
    args.push(`-e ${shQuote(e)}`)
  }

  // 网络（default/空省略）
  const net = hc.NetworkMode
  if (net && net !== 'default') args.push(`--network ${net}`)

  // 额外 hosts
  for (const eh of hc.ExtraHosts ?? []) {
    args.push(`--add-host ${shQuote(eh)}`)
  }

  if (hc.Privileged) args.push('--privileged')

  // 镜像 + 启动命令（无特殊字符的裸词不加引号）
  const image = cfg.Image ?? ''
  if (image) args.push(quoteIfNeeded(image))
  const entry = [...(cfg.Entrypoint ?? []), ...(cfg.Cmd ?? [])]
  if (entry.length) args.push(entry.map(quoteIfNeeded).join(' '))

  return args.join(' ')
}
