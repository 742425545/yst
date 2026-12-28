import { ref } from 'vue'

/**
 * 当前活跃终端会话 ID（跨组件共享）：
 * TerminalView 挂载时登记其活跃窗格，卸载（切到非终端标签）时清空。
 * AI 助手等全局组件用它在"插入终端"时找到目标会话。
 */
export const activeTerminalSession = ref('')
