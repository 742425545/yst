import { ref } from 'vue'
import { defineStore } from 'pinia'

/**
 * 跨视图导航请求：命令面板等"跳过去"的动作落在这里，目标视图消费后清空。
 * 视图可能是新挂载（读一次）也可能是已挂载切回（watch 到变化）。
 */
export const useNavStore = defineStore('nav', () => {
  /** 请求文件面板打开某个目录 */
  const sftpPath = ref<{ serverId: string; path: string } | null>(null)

  function requestSftp(serverId: string, path: string): void {
    sftpPath.value = { serverId, path }
  }

  /** 目标视图取走请求（同一服务器的请求才认） */
  function consumeSftp(serverId: string): string | null {
    const req = sftpPath.value
    if (!req || req.serverId !== serverId) return null
    sftpPath.value = null
    return req.path
  }

  /** 请求日志跟踪视图打开某个文件（SFTP 右键"跟踪日志"等场景） */
  const logPath = ref<{ serverId: string; path: string } | null>(null)

  function requestLog(serverId: string, path: string): void {
    logPath.value = { serverId, path }
  }

  /** 目标视图取走请求（同一服务器的请求才认） */
  function consumeLog(serverId: string): string | null {
    const req = logPath.value
    if (!req || req.serverId !== serverId) return null
    logPath.value = null
    return req.path
  }

  return { sftpPath, requestSftp, consumeSftp, logPath, requestLog, consumeLog }
})
