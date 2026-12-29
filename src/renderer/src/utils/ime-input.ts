import type { Terminal } from '@xterm/xterm'

/**
 * 补发被 xterm 丢弃的输入法提交文本（搜狗拼音：中文预编辑时按 Shift 切英文）。
 *
 * 该场景输入法不触发 compositionend，而是把待上屏字母通过隐藏 textarea 的 insertText 提交；
 * xterm 6.0.0 的 _inputEvent 认为按键按下期间文本已经由键盘事件发过（_keyDownSeen），直接丢弃，
 * 表现为终端里看不到这些字母。这里在按键按下且 xterm 未发送过数据时补发，避免吞字也不重复发。
 */
export function installImeCommitFallback(term: Terminal): void {
  const textarea = term.textarea
  const root = term.element
  if (!textarea || !root) return

  /** 是否有键处于按下状态（keydown 与 keyup 之间） */
  let keyDown = false
  /** 本次按键按下后 xterm 是否已发送过数据（英文空格等由 keypress 发送，不能再补） */
  let emitted = false

  // 挂在终端根节点捕获阶段：先于 xterm 的 textarea 处理重置状态，否则 keydown 自己发送的字符会被漏判
  root.addEventListener(
    'keydown',
    () => {
      keyDown = true
      emitted = false
    },
    true
  )
  root.addEventListener('keyup', () => {
    keyDown = false
  }, true)
  term.onData(() => {
    emitted = true
  })
  // 冒泡阶段挂在 textarea 上：xterm 的捕获监听先处理，若它已发送则本监听看到的 emitted 为 true
  textarea.addEventListener('input', (ev) => {
    const e = ev as InputEvent
    if (!keyDown || emitted || e.inputType !== 'insertText' || !e.data) return
    const data = e.data
    // 延迟一拍再补发：xterm 的 compositionend 可能在 setTimeout 里异步发送同一段文本
    setTimeout(() => {
      if (!emitted) term.input(data, true)
    }, 0)
  })
}
