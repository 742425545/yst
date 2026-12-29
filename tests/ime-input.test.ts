import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Terminal } from '@xterm/xterm'
import { installImeCommitFallback } from '@/utils/ime-input'

/** 极简事件目标：只实现本测试需要的监听与派发 */
class FakeTarget {
  private readonly listeners = new Map<string, Set<(ev: Event) => void>>()

  addEventListener(type: string, fn: (ev: Event) => void): void {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(fn)
  }

  removeEventListener(type: string, fn: (ev: Event) => void): void {
    this.listeners.get(type)?.delete(fn)
  }

  dispatch(type: string, init: Record<string, unknown> = {}): void {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn({ type, ...init } as unknown as Event)
  }
}

/** 极简终端：模拟 xterm 的 onData / input 与 DOM 事件顺序（root 捕获 keydown → textarea 处理） */
function setup(): {
  keydown: (init?: Record<string, unknown>) => void
  keyup: () => void
  input: (init?: Record<string, unknown>) => void
  emit: (data: string) => void
  output: string[]
} {
  const root = new FakeTarget()
  const textarea = new FakeTarget()
  const output: string[] = []
  let onData: ((data: string) => void) | null = null
  const emit = (data: string): void => {
    output.push(data)
    onData?.(data)
  }
  const term = {
    element: root,
    textarea,
    onData: (cb: (data: string) => void) => {
      onData = cb
      return { dispose: () => undefined }
    },
    input: (data: string) => emit(data)
  } as unknown as Terminal
  installImeCommitFallback(term)
  return {
    keydown: (init = {}) => root.dispatch('keydown', init),
    keyup: () => root.dispatch('keyup'),
    input: (init = {}) =>
      textarea.dispatch('input', { inputType: 'insertText', data: 'ls', composed: true, ...init }),
    emit,
    output
  }
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('installImeCommitFallback', () => {
  it('补发搜狗 Shift 切英文时 xterm 丢弃的 insertText', () => {
    const t = setup()
    t.keydown({ key: 'Shift', keyCode: 16 })
    // xterm 的 _inputEvent 此时因 _keyDownSeen 为 true 丢弃事件，不触发 onData
    t.input({ data: 'git' })
    expect(t.output).toEqual([])
    vi.runAllTimers()
    expect(t.output).toEqual(['git'])
  })

  it('xterm 已经由 keypress 发送过的字符不再重复补发', () => {
    const t = setup()
    t.keydown({ key: ' ', keyCode: 229, isComposing: true })
    t.emit(' ') // 模拟 xterm 的 keypress 已发送空格
    t.input({ data: ' ' })
    vi.runAllTimers()
    expect(t.output).toEqual([' '])
  })

  it('组合输入过程中的 insertCompositionText 不处理', () => {
    const t = setup()
    t.keydown({ key: 'Process', keyCode: 229, isComposing: true })
    t.input({ inputType: 'insertCompositionText', data: 'ni' })
    vi.runAllTimers()
    expect(t.output).toEqual([])
  })

  it('xterm 的 compositionend 异步补发先到时不再重复', () => {
    const t = setup()
    t.keydown({ key: 'Shift', keyCode: 16 })
    t.input({ data: 'ls' })
    t.emit('ls') // 模拟 xterm 的 setTimeout 先一步发送
    vi.runAllTimers()
    expect(t.output).toEqual(['ls'])
  })

  it('按键已松开（xterm 会自行发送）时不补发', () => {
    const t = setup()
    t.keydown({ key: 'Shift', keyCode: 16 })
    t.keyup()
    t.emit('ls') // 模拟 xterm 的 _inputEvent 自行发送
    t.input({ data: 'ls' })
    vi.runAllTimers()
    expect(t.output).toEqual(['ls'])
  })
})
