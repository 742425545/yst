import type { PaneLayout } from '@shared/types'

/**
 * 分屏布局树操作（纯函数）：终端分屏的拆分/关闭/遍历。
 * 树存在 TabInfo.panes（渲染进程内部状态，会话级不落盘），叶子 sessionId 对应主进程终端会话。
 */

/** 窗格上限（防止无限拆分把渲染压垮） */
export const PANE_LIMIT = 4

/** 统计树里的叶子数 */
export function paneCount(layout: PaneLayout | undefined): number {
  if (!layout) return 0
  return layout.type === 'leaf' ? 1 : paneCount(layout.first) + paneCount(layout.second)
}

/** 遍历全部叶子的 sessionId */
export function paneSessions(layout: PaneLayout | undefined): string[] {
  if (!layout) return []
  if (layout.type === 'leaf') return [layout.sessionId]
  return [...paneSessions(layout.first), ...paneSessions(layout.second)]
}

/**
 * 对指定叶子做一次拆分：叶子位置替换为 split（新窗格放 second）。
 * 找不到目标（已被拆掉）或超上限时原样返回。
 */
export function splitPane(layout: PaneLayout, targetId: string, dir: 'h' | 'v', newId: string): PaneLayout {
  if (paneCount(layout) >= PANE_LIMIT) return layout
  if (layout.type === 'leaf') {
    if (layout.sessionId !== targetId) return layout
    return { type: 'split', dir, first: layout, second: { type: 'leaf', sessionId: newId } }
  }
  return {
    ...layout,
    first: splitPane(layout.first, targetId, dir, newId),
    second: splitPane(layout.second, targetId, dir, newId)
  }
}

/**
 * 移除指定叶子：所在 split 退化成另一棵子树。移除后整棵是单叶则返回 undefined（回单窗格）。
 */
export function removePane(layout: PaneLayout, targetId: string): PaneLayout | undefined {
  if (layout.type === 'leaf') return layout.sessionId === targetId ? undefined : layout
  const first = removePane(layout.first, targetId)
  const second = removePane(layout.second, targetId)
  if (!first && !second) return undefined
  if (!first) return second
  if (!second) return first
  return { ...layout, first, second }
}
