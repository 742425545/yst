import { app, BrowserWindow, Menu, session } from 'electron'
import { join } from 'path'
import { SPLASH_HTML } from './splash'
import { isTrustedOrigin, isTrustedRendererUrl, openExternalSafe } from './security'

// 渲染层不走系统代理：避免代理软件劫持 localhost 导致窗口加载 dev 服务器超时
// （SSH/SFTP 连接在主进程直连 TCP，不受此开关影响）
app.commandLine.appendSwitch('no-proxy-server')
// 关闭 Chromium 沙箱：显著加快启动（EDR 环境下沙箱初始化尤其慢）。
// 渲染层仅加载本地内容且 contextIsolation 开启，风险可控（VS Code 同款做法）。
app.commandLine.appendSwitch('no-sandbox')

// ============ 单实例锁：再次双击 exe 时聚焦已有窗口而不是双开 ============
// E2E 自测模式使用独立 userData：单实例锁/缓存与正在运行的正式实例物理隔离，
// 开发时不用关掉正在用的 YSTerm 也能跑自测（锁和缓存共用 userData，否则开发实例起不来）
if (process.env.YST_E2E === '1') {
  app.setPath('userData', join(app.getPath('userData'), 'e2e-run'))
}
const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    const win = BrowserWindow.getAllWindows().find((w) => !w.getParentWindow())
    if (win) {
      if (win.isMinimized()) win.restore()
      win.show()
      win.focus()
    }
  })
}

/**
 * 启动性能要点：本文件顶层只 import 轻量模块（electron/splash 字符串），
 * ssh2 等重依赖全部放在 whenReady 之后懒加载——保证闪屏第一时间弹出。
 */

/** 启动闪屏窗口（轻量 data URL 页面，瞬时显示） */
let splash: BrowserWindow | null = null

function createSplash(): void {
  splash = new BrowserWindow({
    width: 460,
    height: 300,
    frame: false,
    transparent: true,
    resizable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    center: true,
    show: true,
    backgroundColor: '#00000000'
  })
  splash.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(SPLASH_HTML))
  // 兜底：主窗口无论如何 15 秒内必须接管，关掉闪屏
  setTimeout(() => closeSplash(), 15000)
}

function closeSplash(): void {
  if (splash && !splash.isDestroyed()) splash.close()
  splash = null
}

/** 主窗口引用（titleBarOverlay 颜色更新只作用于它；闪屏等辅助窗口没有 overlay 配置） */
import { setMainWindow } from './window'

/**
 * 创建主窗口（无边框 + 系统叠加按钮，网页侧自绘标题栏拖拽区）
 */
function createWindow(): void {
  const win = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 960,
    minHeight: 600,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: '#16181d',
    frame: false,
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#1b1e24',
      symbolColor: '#c9cdd4',
      height: 34
    },
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false,
      devTools: !app.isPackaged
    }
  })

  // 主窗口就绪后接管显示，关闭闪屏
  win.once('ready-to-show', () => {
    closeSplash()
    win.show()
  })

  // 渲染层 console 转发到主进程标准输出（仅开发排查用，生产关闭避免泄露日志）
  if (!app.isPackaged) {
    win.webContents.on('console-message', (...args: unknown[]) => {
      const first = args[0] as { message?: string }
      const message = typeof first?.message === 'string' ? first.message : String(args[2] ?? '')
      console.log('[renderer]', message)
    })
  }

  // 只允许应用自身页面驻留主窗口：阻止导航到外部/被注入页面（preload 会对任何加载页暴露 window.api）
  const guardNavigation = (_e: Electron.Event, url: string): void => {
    if (!isTrustedRendererUrl(url)) {
      console.warn('已拦截主窗口导航', url)
      _e.preventDefault()
    }
  }
  win.webContents.on('will-navigate', guardNavigation)
  win.webContents.on('will-redirect', guardNavigation)

  // 外部链接一律走系统默认浏览器（仅限 http/https），不在应用内开新窗口
  win.webContents.setWindowOpenHandler((details) => {
    if (isTrustedRendererUrl(details.url)) return { action: 'allow' }
    void openExternalSafe(details.url)
    return { action: 'deny' }
  })

  if (process.env.ELECTRON_RENDERER_URL) {
    win.loadURL(process.env.ELECTRON_RENDERER_URL).catch((e) => console.error('加载开发页面失败', e))
  } else {
    win.loadFile(join(__dirname, '../renderer/index.html')).catch((e) => console.error('加载页面失败', e))
  }

  setMainWindow(win)
  win.on('closed', () => setMainWindow(null))
}

app.whenReady().then(async () => {
  if (!gotLock) return
  app.setAppUserModelId('com.yst.ysterm')
  // 生产环境移除默认菜单（禁用 Ctrl+Shift+I/F12/Ctrl+R 等默认快捷键）
  Menu.setApplicationMenu(null)

  // 权限最小化：仅允许受信页面使用通知（传输完成提醒），其余（媒体/剪贴板/定位等）一律拒绝
  session.defaultSession.setPermissionRequestHandler((wc, permission, callback) => {
    callback(permission === 'notifications' && isTrustedRendererUrl(wc.getURL()))
  })
  session.defaultSession.setPermissionCheckHandler((_wc, permission, requestingOrigin) => {
    return permission === 'notifications' && isTrustedOrigin(requestingOrigin)
  })

  // 1) 闪屏第一时间弹出（此时还没加载任何重依赖）
  createSplash()

  // 2) 懒加载注册 IPC（会连带加载 ssh2 等重模块）
  const { registerIpc } = await import('./ipc')
  registerIpc()

  // 3) 主窗口开始加载
  createWindow()

  // 开发自测模式：YST_E2E=1 时跑完端到端自测后自动退出
  if (process.env.YST_E2E === '1') {
    setTimeout(() => {
      void import('./e2e')
        .then((m) => m.runE2E())
        .catch((e) => console.error('E2E 启动失败', e))
    }, 1500)
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

// 退出前：落盘配置、取消进行中的部署、断开全部 SSH 连接；失败/超时兜底强制退出避免卡死
let quitCleaned = false
app.on('will-quit', (e) => {
  if (quitCleaned) return
  e.preventDefault()
  const finish = (): void => {
    if (quitCleaned) return
    quitCleaned = true
    clearTimeout(fallback)
    app.quit()
  }
  const fallback = setTimeout(() => {
    console.warn('退出清理超时，强制退出')
    finish()
  }, 3000)
  void Promise.all([
    import('./services/connection-manager'),
    import('./services/deploy-service'),
    import('./store/config-store')
  ])
    .then(([cm, ds, cs]) => {
      try {
        ds.deployService.cancelAll()
        cm.connectionManager.disconnectAll()
      } finally {
        cs.configStore.flush()
      }
    })
    .catch((err) => {
      console.error('退出清理失败', err)
    })
    .finally(finish)
})
