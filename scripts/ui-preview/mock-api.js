// UI 自查用：模拟主进程 preload 暴露的 window.api（仅本地预览，不进应用，build 不会清掉本目录）
(function () {
  const containers = [
    {
      id: 'c'.repeat(64), name: 'nginx-proxy-with-long-name', image: 'harbor.internal.cn/production-team/web-stack/nginx-with-modules:1.25.3-alpine', state: 'running',
      statusText: 'Up 3 days (healthy)', ports: '0.0.0.0:80->80/tcp, 0.0.0.0:443->443/tcp, 0.0.0.0:8080->8080/tcp, 0.0.0.0:8443->8443/tcp',
      composeProject: 'web-stack', createdAt: Date.now() - 3 * 86400e3,
      cpuPercent: 3.1, memUsedBytes: 88 * 1024 ** 2, memLimitBytes: 512 * 1024 ** 2
    },
    {
      id: 'a'.repeat(64), name: 'redis', image: 'redis:7-alpine', state: 'running',
      statusText: 'Up 3 days', ports: '127.0.0.1:6379->6379/tcp',
      composeProject: 'web-stack', createdAt: Date.now() - 3 * 86400e3,
      cpuPercent: 0.8, memUsedBytes: 36 * 1024 ** 2, memLimitBytes: 256 * 1024 ** 2
    },
    {
      id: 'b'.repeat(64), name: 'app-backend', image: 'registry.cn/app:1.4.2', state: 'running',
      statusText: 'Up 2 hours', ports: '0.0.0.0:8080->8080/tcp',
      composeProject: '', createdAt: Date.now() - 2 * 3600e3,
      cpuPercent: 67.4, memUsedBytes: 1.2 * 1024 ** 3, memLimitBytes: 2 * 1024 ** 3
    },
    {
      id: 'd'.repeat(64), name: 'worker', image: 'registry.cn/app:1.4.2', state: 'exited',
      statusText: 'Exited (137) 2 hours ago', ports: '',
      composeProject: '', createdAt: Date.now() - 2 * 3600e3
    },
    {
      id: 'e'.repeat(64), name: 'old-api', image: 'nginx:1.24', state: 'exited',
      statusText: 'Exited (0) 5 days ago', ports: '',
      composeProject: '', createdAt: Date.now() - 5 * 86400e3
    }
  ]
  const images = [
    { id: 'i'.repeat(64), repository: 'nginx', tag: '1.25', sizeBytes: 187e6, createdAt: Date.now() - 5 * 86400e3, inUse: true },
    { id: 'f'.repeat(64), repository: 'redis', tag: '7-alpine', sizeBytes: 40e6, createdAt: Date.now() - 5 * 86400e3, inUse: true },
    { id: 'g'.repeat(64), repository: 'registry.cn/app', tag: '1.4.2', sizeBytes: 612e6, createdAt: Date.now() - 2 * 3600e3, inUse: true },
    { id: 'h'.repeat(64), repository: 'nginx', tag: '1.24', sizeBytes: 187e6, createdAt: Date.now() - 5 * 86400e3, inUse: false },
    { id: 'x'.repeat(64), repository: '<none>', tag: '<none>', sizeBytes: 318e6, createdAt: Date.now() - 2 * 86400e3, inUse: false },
    { id: 'y'.repeat(64), repository: '<none>', tag: '<none>', sizeBytes: 94e6, createdAt: Date.now() - 86400e3, inUse: false }
  ]
  const volumes = [
    { name: 'web-stack_nginx-conf', driver: 'local', mountpoint: '/var/lib/docker/volumes/web-stack_nginx-conf/_data', links: ['nginx-proxy-with-long-name'] },
    { name: 'app-data', driver: 'local', mountpoint: '/var/lib/docker/volumes/app-data/_data', links: ['app-backend'] },
    { name: 'orphan-vol-c3f8', driver: 'local', mountpoint: '/var/lib/docker/volumes/orphan-vol-c3f8/_data', links: [] }
  ]
  const networks = [
    { id: 'net' + 'a'.repeat(9), name: 'bridge', driver: 'bridge', subnet: '172.17.0.0/16', containers: [{ name: 'old-api', ip: '172.17.0.3' }], builtin: true },
    { id: 'net' + 'b'.repeat(9), name: 'web-stack_default', driver: 'bridge', subnet: '172.18.0.0/16', containers: [{ name: 'nginx-proxy-with-long-name', ip: '172.18.0.2' }, { name: 'redis', ip: '172.18.0.3' }], builtin: false },
    { id: 'net' + 'c'.repeat(9), name: 'host', driver: 'host', subnet: '', containers: [], builtin: true },
    { id: 'net' + 'd'.repeat(9), name: 'none', driver: 'null', subnet: '', containers: [], builtin: true }
  ]
  // 多播：真实 preload 走 ipcRenderer.on 支持多 listener，mock 对齐
  const listeners = new Set()
  let logTimer = null
  let eventTimer = null
  let eventSeq = 0

  // 部署中心预览数据：独立部署分组 + 方案（步骤流水线）
  const deployProfiles = [
    {
      id: 'd1', name: '用户中心 user-svc', serverId: 's1', groupId: 'dg1',
      steps: [
        { id: 'st1', type: 'localCmd', name: '本地构建', enabled: true, command: '', cwd: '' },
        { id: 'st2', type: 'upload', name: '上传构建产物', enabled: true, localPaths: [], remotePath: '/tmp/yst-deploy' },
        { id: 'st3', type: 'remoteCmd', name: '拷入容器', enabled: true, remoteCommand: 'docker cp {remoteFile} user-svc:/app' },
        { id: 'st4', type: 'remoteCmd', name: '重启容器', enabled: true, remoteCommand: 'docker restart user-svc' },
        { id: 'st5', type: 'probe', name: '启动探针', enabled: true, remoteCommand: "docker logs --since 2m user-svc 2>&1 | grep -m1 'Started'", probeIntervalSec: 3, probeTimeoutSec: 120 }
      ],
      createdAt: 0, updatedAt: 0, lastRunAt: Date.now() - 3600e3, lastRunResult: 'done'
    },
    {
      id: 'd2', name: '订单中心 order-svc', serverId: 's1', groupId: 'dg1',
      steps: [
        { id: 'st6', type: 'localCmd', name: '本地构建', enabled: true, command: '', cwd: '' },
        { id: 'st7', type: 'upload', name: '上传完整包', enabled: true, localPaths: [], remotePath: '/tmp/yst-deploy' }
      ],
      createdAt: 0, updatedAt: 0, lastRunAt: Date.now() - 2 * 86400e3, lastRunResult: 'failed'
    },
    {
      id: 'd3', name: '前端 web-admin', serverId: 's1', groupId: 'dg2',
      steps: [
        { id: 'st8', type: 'upload', name: '上传 dist', enabled: true, localPaths: [], remotePath: '/tmp/yst-deploy' }
      ],
      createdAt: 0, updatedAt: 0, lastRunAt: 0
    },
    {
      id: 'd4', name: '运维脚本仓库同步', serverId: 's1', groupId: '',
      steps: [],
      createdAt: 0, updatedAt: 0, lastRunAt: 0
    }
  ]
  const deployGroups = [
    { id: 'dg1', name: '电商平台', order: 0 },
    { id: 'dg2', name: '数据中台', order: 1 }
  ]
  const config = {
    servers: [
      {
        id: 's1', name: '生产-Web01', host: '10.0.1.11', port: 22, username: 'root',
        authMethod: 'password', groupId: '', createdAt: 0, lastConnectedAt: Date.now()
      },
      {
        id: 's2', name: '构建机-192.168.2.5', host: '192.168.2.5', port: 22, username: 'ci',
        authMethod: 'password', groupId: '', createdAt: 0, lastConnectedAt: 0
      }
    ],
    groups: [], quickCommands: [], credentials: [],
    deployProfiles, deployGroups,
    forwards: [
      { id: 'f1', serverId: 's1', forwardType: 'local', listenHost: '127.0.0.1', listenPort: 16379, targetHost: '127.0.0.1', targetPort: 6379, autoStart: true },
      { id: 'f2', serverId: 's1', forwardType: 'local', listenHost: '127.0.0.1', listenPort: 13306, targetHost: '192.168.10.23', targetPort: 3306, autoStart: true },
      { id: 'f3', serverId: 's1', forwardType: 'remote', listenHost: '0.0.0.0', listenPort: 18080, targetHost: '127.0.0.1', targetPort: 3000, autoStart: false },
      { id: 'f4', serverId: 's1', forwardType: 'local', listenHost: '127.0.0.1', listenPort: 19200, targetHost: '172.16.8.51', targetPort: 9200, autoStart: false }
    ],
    settings: {
      uiTheme: 'light', fontFamily: 'Consolas', fontSize: 13, terminalTheme: 'dark',
      cursorStyle: 'block', copyOnSelect: true, downloadDir: 'C:\\Downloads',
      transferConcurrency: 4, keepaliveInterval: 30, autoReconnect: true,
      restoreTabs: false, notifyOnDone: true
    }
  }
  const clone = () => JSON.parse(JSON.stringify(config))

  // SFTP 假目录树
  const fakeFs = {
    '/': [['bin', 'dir'], ['data', 'dir'], ['opt', 'dir'], ['root', 'dir']],
    '/root': [['.bashrc', 'file'], ['app', 'dir']],
    '/data': [['app', 'dir'], ['web', 'dir']],
    '/data/app': [['app.jar', 'file'], ['logs', 'dir']],
    '/data/web': [['index.html', 'file']],
    '/opt': [['tools', 'dir']],
    '/opt/tools': [['deploy.sh', 'file']]
  }

  window.api = {
    getConfig: async () => clone(),
    getAppVersion: async () => '1.0.0',
    // 服务器局部保存（收藏/颜色/分组拖动）：对齐真实 IPC，写回后返回完整 AppData
    saveServer: async (req) => {
      const i = config.servers.findIndex((x) => x.id === req.server.id)
      if (i >= 0) config.servers[i] = { ...config.servers[i], ...req.server }
      else config.servers.push(req.server)
      return clone()
    },
    // 部署方案/分组 CRUD（对齐真实 IPC：变更后返回完整 AppData）
    saveDeployProfile: async (p) => {
      const i = config.deployProfiles.findIndex((x) => x.id === p.id)
      if (i >= 0) config.deployProfiles[i] = { ...config.deployProfiles[i], ...p, updatedAt: Date.now() }
      else config.deployProfiles.push({ ...p, createdAt: Date.now(), updatedAt: Date.now(), lastRunAt: 0 })
      return clone()
    },
    deleteDeployProfile: async (req) => {
      config.deployProfiles = config.deployProfiles.filter((p) => p.id !== req.id)
      return clone()
    },
    saveDeployGroup: async (g) => {
      const i = config.deployGroups.findIndex((x) => x.id === g.id)
      if (i >= 0) config.deployGroups[i] = g
      else config.deployGroups.push(g)
      return clone()
    },
    deleteDeployGroup: async (req) => {
      config.deployGroups = config.deployGroups.filter((g) => g.id !== req.id)
      for (const p of config.deployProfiles) if (p.groupId === req.id) p.groupId = ''
      return clone()
    },
    connect: async (req) => {
      // 真实主进程连上会推 conn:status；mock 也推，否则依赖连接态的界面（nginx/监控等）会拒操作
      setTimeout(() => {
        for (const cb of listeners) cb({ topic: 'conn:status', payload: { serverId: req.id, status: 'connected' } })
      }, 30)
    },
    disconnect: async (req) => {
      for (const cb of listeners) cb({ topic: 'conn:status', payload: { serverId: req.id, status: 'disconnected' } })
    },
    // 快速命令（对齐真实 IPC：upsert / 删除后返回完整 AppData）
    saveQuickCommand: async (cmd) => {
      const i = config.quickCommands.findIndex((c) => c.id === cmd.id)
      if (i >= 0) config.quickCommands[i] = cmd
      else config.quickCommands.push(cmd)
      return clone()
    },
    deleteQuickCommand: async (req) => {
      config.quickCommands = config.quickCommands.filter((c) => c.id !== req.id)
      return clone()
    },
    onEvent: (cb) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    termOpen: async () => {}, termWrite: async () => {}, termResize: async () => {}, termClose: async () => {},
    termExecOpen: async () => {},
    // SFTP：极小的假目录树（[名字, 类型]），不存在的目录报错，用来验证“文件面板跟随终端目录”
    sftpRealpath: async (req) => {
      // 故意延迟 600ms：真实 SFTP 查询不是瞬间返回，用于验证 cd 后立刻点文件时的时序
      await new Promise((r) => setTimeout(r, 600))
      return req.serverId === 's1' ? '/root' : '/home/ci'
    },
    sftpList: async (req) => {
      const dir = req.path.replace(/\/+$/, '') || '/'
      const entries = fakeFs[dir]
      if (!entries) throw new Error(`.NoSuchFile: ${req.path}`)
      return entries.map(([name, fileType]) => ({ name, fileType, size: 1024, mtime: 0, permissions: 'rwxr-xr-x' }))
    },
    monitorToggle: async () => {},
    forwardListRuntime: async () => [
      { ruleId: 'f1', status: 'running', connectionCount: 3 },
      { ruleId: 'f2', status: 'running', connectionCount: 0 },
      { ruleId: 'f3', status: 'stopped', connectionCount: 0 },
      { ruleId: 'f4', status: 'error', error: 'listen EADDRINUSE: address already in use 127.0.0.1:19200', connectionCount: 0 }
    ],
    forwardStart: async () => {},
    forwardStop: async () => {},
    setTitleBarColors: async () => {},
    transfers: async () => [],
    transferQueuePausedGet: async () => false,
    // NGINX：假配置（含一条非表单托管的 proxy_set_header 与带 http2 的 listen，用于验证不被误删/误改）
    nginxDetect: async () => ({
      ok: true,
      instances: [
        { key: 'host', mode: 'host', version: '1.24.0', confDir: '/etc/nginx/conf.d' },
        {
          key: 'docker:web-proxy',
          mode: 'docker',
          containerName: 'web-proxy',
          image: 'nginx:1.25-alpine',
          version: '1.25.3',
          confDir: '/data/nginx/conf.d'
        },
        {
          key: 'docker:openresty',
          mode: 'docker',
          containerName: 'openresty',
          image: 'openresty/openresty:1.21',
          version: '1.21.4.1',
          note: '该容器的配置目录未挂载到宿主机，无法读写配置文件（仍可校验/重载）'
        }
      ],
      warnings: []
    }),
    nginxLoad: async () => [
      {
        fileName: 'default.conf',
        content: '',
        ast: [
          {
            name: 'server',
            args: [],
            block: [
              { name: 'listen', args: ['443', 'ssl', 'http2'] },
              { name: 'listen', args: ['80'] },
              { name: 'server_name', args: ['a.com'] },
              {
                name: 'location',
                args: ['/'],
                block: [
                  { name: 'proxy_pass', args: ['http://127.0.0.1:8080'] },
                  { name: 'proxy_set_header', args: ['X-Forwarded-Proto', '$scheme'] }
                ]
              }
            ]
          }
        ]
      }
    ],
    nginxSave: async () => ({ ok: true, testOk: true, output: 'ok', backupName: 'default.conf.bak.20261210-140000' }),
    nginxTest: async () => ({ ok: true, output: 'nginx: configuration file test is successful' }),
    nginxReload: async () => ({ ok: true, output: '' }),
    nginxBackups: async () => [],
    nginxRollback: async () => ({ ok: true }),
    getLastDeployRuns: async () => ({}),
    deployRun: async (req) => {
      // 模拟一条真实部署事件流：runStart -> 上传进度 -> 解压日志 -> runDone（时间线/弹窗流程自查用）
      const runId = 'r-mock-' + Date.now()
      const ev = (kind, extra, delay) =>
        setTimeout(() => {
          for (const cb of listeners) {
            cb({ topic: 'deploy:progress', payload: { runId, profileId: req.id, kind, ...extra } })
          }
        }, delay)
      ev('runStart', { totalSteps: 2, profileName: 'mock' }, 60)
      ev('stepStart', { stepIndex: 0, host: '生产-Web01' }, 100)
      ev('uploadProgress', { stepIndex: 0, host: '生产-Web01', transferredBytes: 4.2e6, totalBytes: 9.8e6 }, 400)
      ev('uploadProgress', { stepIndex: 0, host: '生产-Web01', transferredBytes: 9.8e6, totalBytes: 9.8e6 }, 800)
      ev('stepDone', { stepIndex: 0, host: '生产-Web01', durationMs: 2100 }, 1000)
      ev('stepStart', { stepIndex: 1, host: '生产-Web01' }, 1100)
      ev('stepLog', { stepIndex: 1, host: '生产-Web01', stream: 'stdout', text: '$ unzip -o dataAggregation.zip -d /data/volumes/nginx/.yst-deploy' }, 1300)
      ev('stepLog', { stepIndex: 1, host: '生产-Web01', stream: 'stdout', text: 'Archive:  dataAggregation.zip\n  inflating: dist/index.html' }, 1600)
      ev('stepDone', { stepIndex: 1, host: '生产-Web01', durationMs: 900 }, 1900)
      ev('runDone', { durationMs: 3200 }, 2100)
      return { ok: true, runId }
    },
    deployCancel: async () => ({ ok: true }),
    // 系统文件选择器 mock：返回固定路径（携带 defaultPath 表示“记忆定位”已生效，用于控制台断言）
    openFilePicker: async (req) => {
      console.log('[mock] openFilePicker defaultPath =', req.defaultPath ?? '(空，首次)')
      return ['D:\\Downloads\\rsd\\dataAggregation.zip', 'D:\\Downloads\\rsd\\dataCatalog.zip']
    },
    openDirPicker: async (req) => {
      console.log('[mock] openDirPicker defaultPath =', req.defaultPath ?? '(空，首次)')
      return 'D:\\Downloads\\rsd'
    },
    dockerDetect: async () => ({ ok: true, version: '24.0.7', reason: 'ok' }),
    // 真实 IPC 走结构化克隆每次返回新对象，mock 对齐（避免共享引用掩盖/制造渲染问题）
    dockerList: async () => JSON.parse(JSON.stringify(containers)),
    dockerAction: async (req) => {
      const c = containers.find((x) => x.id === req.containerId)
      if (req.action === 'remove') containers.splice(containers.indexOf(c), 1)
      else if (req.action === 'stop') { c.state = 'exited'; c.statusText = 'Exited (0) 1 second ago'; delete c.cpuPercent; delete c.memUsedBytes }
      else { c.state = 'running'; c.statusText = 'Up 1 second'; c.cpuPercent = 1.0; c.memUsedBytes = 20 * 1024 ** 2 }
      return { ok: true }
    },
    dockerLogsStart: async (req) => {
      const key = req.serverId + ':' + req.containerId
      let n = 1
      logTimer = setInterval(() => {
        const env = {
          topic: 'docker:logs',
          payload: { logKey: key, data: '2026-12-03T10:24:01.000000000Z mock 日志流第 ' + (n++) + ' 行，用于验证抽屉滚动与跟随\n' }
        }
        for (const cb of listeners) cb(env)
      }, 800)
    },
    dockerLogsStop: async () => { clearInterval(logTimer) },
    dockerImages: async () => JSON.parse(JSON.stringify(images)),
    dockerImageAction: async (req) => {
      if (req.action === 'remove') {
        const i = images.find((x) => x.id.startsWith(req.ref) || `${x.repository}:${x.tag}` === req.ref)
        if (i) images.splice(images.indexOf(i), 1)
        return { ok: true }
      }
      // pull：流式推几行后结束
      const key = req.serverId + ':' + req.ref
      const lines = [req.ref + ': Pulling from library', 'a7c4e91f: Pull complete', 'Digest: sha256:' + '0'.repeat(64), 'Status: Downloaded newer image for ' + req.ref]
      let i = 0
      const t = setInterval(() => {
        if (i < lines.length) {
          for (const cb of listeners) cb({ topic: 'docker:pull', payload: { key, line: lines[i++] } })
        } else {
          clearInterval(t)
          for (const cb of listeners) cb({ topic: 'docker:pull-end', payload: { key, ok: true } })
        }
      }, 400)
      return { ok: true }
    },
    dockerPrune: async () => ({ ok: true, reclaimedText: '412MB' }),
    dockerVolumes: async () => JSON.parse(JSON.stringify(volumes)),
    dockerVolumeAction: async (req) => {
      if (req.action === 'prune') {
        for (let i = volumes.length - 1; i >= 0; i--) if (!volumes[i].links.length) volumes.splice(i, 1)
        return { ok: true }
      }
      const v = volumes.find((x) => x.name === req.name)
      if (v) volumes.splice(volumes.indexOf(v), 1)
      return { ok: true }
    },
    dockerNetworks: async () => JSON.parse(JSON.stringify(networks)),
    dockerNetworkAction: async (req) => {
      const n = networks.find((x) => x.id === req.networkId)
      if (n && !n.builtin) networks.splice(networks.indexOf(n), 1)
      return { ok: true }
    },
    dockerInspect: async (req) => {
      const c = containers.find((x) => x.id === req.containerId)
      return {
        id: req.containerId, name: c?.name ?? '', image: c?.image ?? '',
        statusText: c?.statusText ?? '', createdAt: c?.createdAt ?? 0,
        restartPolicy: 'unless-stopped', network: 'web-stack_default (172.18.0.2)',
        ports: ['0.0.0.0:80 → 80/tcp', '0.0.0.0:443 → 443/tcp'],
        mounts: ['/data/nginx/conf.d → /etc/nginx/conf.d (只读)'],
        env: ['TZ=Asia/Shanghai', 'WORKERS=4'],
        command: 'nginx -g daemon off;',
        runCommand: "docker run -d --name 'nginx-proxy' --restart unless-stopped -p 80:80 -p 443:443 -v '/data/nginx/conf.d':'/etc/nginx/conf.d':ro -e 'TZ=Asia/Shanghai' nginx:1.25 nginx -g 'daemon off;'",
        cpuPercent: c?.cpuPercent, memUsedBytes: c?.memUsedBytes, memLimitBytes: c?.memLimitBytes,
        netRxBytes: 1.2e9, netTxBytes: 3.4e8
      }
    },
    dockerEventsToggle: async (req) => {
      if (req.enabled && !eventTimer) {
        const acts = [
          { type: 'container', action: 'start', target: 'worker', detail: '' },
          { type: 'container', action: 'die', target: 'old-api', detail: 'exit 0' },
          { type: 'image', action: 'pull', target: 'nginx:1.26', detail: '' },
          { type: 'network', action: 'connect', target: 'web-stack_default', detail: 'worker' },
          { type: 'volume', action: 'mount', target: 'app-data', detail: '' }
        ]
        eventTimer = setInterval(() => {
          const ev = acts[eventSeq++ % acts.length]
          for (const cb of listeners) {
            cb({ topic: 'docker:event', payload: { serverId: req.serverId, ts: Date.now(), ...ev } })
          }
        }, 1500)
      } else if (!req.enabled) {
        clearInterval(eventTimer)
        eventTimer = null
      }
    }
  }
  // 自查钩子：页面里手动推一条主进程事件（模拟重连等），`window.__ystEmit({ topic, payload })`
  window.__ystEmit = (env) => {
    for (const cb of listeners) cb(env)
  }
})()
