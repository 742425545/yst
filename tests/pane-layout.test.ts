import { describe, expect, it } from 'vitest'
import { paneCount, paneSessions, removePane, splitPane } from '../src/renderer/src/utils/pane-layout'

/** 单叶布局 */
const leaf = { type: 'leaf' as const, sessionId: 't1' }

describe('paneCount / paneSessions', () => {
  it('单叶与多叶统计', () => {
    expect(paneCount(undefined)).toBe(0)
    expect(paneCount(leaf)).toBe(1)
    const two = splitPane(leaf, 't1', 'h', 't2')
    expect(paneCount(two)).toBe(2)
    expect(paneSessions(two)).toEqual(['t1', 't2'])
  })
})

describe('splitPane', () => {
  it('拆分目标叶子：原叶在前、新叶在后', () => {
    const two = splitPane(leaf, 't1', 'v', 't2')
    expect(two).toEqual({
      type: 'split',
      dir: 'v',
      first: { type: 'leaf', sessionId: 't1' },
      second: { type: 'leaf', sessionId: 't2' }
    })
  })
  it('非目标叶子不动', () => {
    expect(splitPane(leaf, 'other', 'h', 't2')).toBe(leaf)
  })
  it('上限 4 个：第 5 个拆不进去', () => {
    let l: ReturnType<typeof splitPane> = leaf
    for (const id of ['t2', 't3', 't4']) l = splitPane(l, 't1', 'h', id)
    expect(paneCount(l)).toBe(4)
    const five = splitPane(l, 't1', 'h', 't5')
    expect(paneCount(five)).toBe(4)
  })
})

describe('removePane', () => {
  it('拆掉一个回单叶', () => {
    const two = splitPane(leaf, 't1', 'h', 't2')
    expect(removePane(two, 't2')).toEqual(leaf)
    expect(removePane(two, 't1')).toEqual({ type: 'leaf', sessionId: 't2' })
  })
  it('三叶删中间的：兄弟吸收', () => {
    const two = splitPane(leaf, 't1', 'h', 't2')
    const three = splitPane(two, 't2', 'v', 't3')
    const after = removePane(three, 't2')
    expect(paneSessions(after)).toEqual(['t1', 't3'])
  })
  it('最后一个删掉返回 undefined', () => {
    expect(removePane(leaf, 't1')).toBeUndefined()
  })
})
