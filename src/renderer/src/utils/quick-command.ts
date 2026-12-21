import type { QuickCommand } from '@shared/types'

/**
 * 快速命令的纯函数工具：命令列表归一 / {占位符} 提取与替换。
 * 终端点击发送与设置页编辑器预览共用，保证两边对"什么是参数"的判定一致。
 */

/** 归一命令列表：有多步序列时忽略单命令字段 */
export function qcCommandList(qc: Pick<QuickCommand, 'command' | 'steps'>): string[] {
  if (qc.steps?.length) return qc.steps
  return [qc.command]
}

/**
 * 提取一组命令里的全部 {占位符} 名（按出现顺序去重）。
 * 花括号里不能有花括号与空白。
 */
export function qcParams(commands: string[]): string[] {
  const names: string[] = []
  for (const cmd of commands) {
    for (const m of cmd.matchAll(/\{([^{}\s]+)\}/g)) {
      if (!names.includes(m[1])) names.push(m[1])
    }
  }
  return names
}

/** 把命令里的 {占位符} 替换为填写的值；值里的反斜杠/引号不转义（用户填的就是字面内容） */
export function qcApplyParams(command: string, values: Record<string, string>): string {
  return command.replace(/\{([^{}\s]+)\}/g, (raw, name: string) => values[name] ?? raw)
}
