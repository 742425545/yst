import { resolve } from 'path'
import { defineConfig } from 'vitest/config'

// 单测仅覆盖纯逻辑模块（nginx 解析器 / 部署工具 / 导入导出等），别名与主进程一致
export default defineConfig({
  resolve: {
    alias: {
      '@shared': resolve(__dirname, 'src/shared')
    }
  }
})
