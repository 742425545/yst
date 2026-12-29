import { BrowserWindow } from 'electron'

/** 主窗口引用：titleBarOverlay 颜色更新等只作用于主窗口（闪屏等辅助窗口没有 overlay 配置） */
let mainWindow: BrowserWindow | null = null

/** 记录主窗口（创建后调用；销毁后置空） */
export function setMainWindow(win: BrowserWindow | null): void {
  mainWindow = win
}

/** 取主窗口（已销毁时返回 null） */
export function getMainWindow(): BrowserWindow | null {
  return mainWindow && !mainWindow.isDestroyed() ? mainWindow : null
}
