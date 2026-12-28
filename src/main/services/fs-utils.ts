/** 权限位转 rwx 字符串（如 rwxr-xr-x） */
export function modeToRwx(mode: number): string {
  const bitChars = ['r', 'w', 'x']
  let out = ''
  // 从 bit8（属主 r）到 bit0（其他 x）逐位映射
  for (let i = 8; i >= 0; i--) {
    const on = (mode >> i) & 1
    out += on ? bitChars[(8 - i) % 3] : '-'
  }
  return out
}
