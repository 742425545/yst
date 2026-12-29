import { resolve } from 'path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import vue from '@vitejs/plugin-vue'

export default defineConfig({
  main: {
    // 主进程打包：外部依赖（ssh2 等）保持 require，不打进产物
    plugins: [externalizeDepsPlugin()],
    resolve: {
      alias: {
        '@shared': resolve(__dirname, 'src/shared')
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    resolve: {
      alias: {
        '@shared': resolve(__dirname, 'src/shared')
      }
    }
  },
  renderer: {
    // 强制 IPv4：Node 24 下 vite 默认只绑 [::1]，Electron 走 IPv4 会连接超时
    // 本机 5173 端口被系统里其它软件劫持（监听正常但回环连接超时），改用 5199
    server: {
      host: '127.0.0.1',
      port: 5199
    },
    resolve: {
      alias: {
        '@': resolve(__dirname, 'src/renderer/src'),
        '@shared': resolve(__dirname, 'src/shared')
      }
    },
    plugins: [vue()]
  }
})
