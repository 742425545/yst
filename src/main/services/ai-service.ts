import type { AiChatRequest, AiChatResultEvent, AiConfigSaveRequest, AiStatus } from '@shared/types'
import { connectionManager } from './connection-manager'
import { configStore } from '../store/config-store'
import { aiKeyStore } from '../store/ai-key-store'

/** 内置系统提示词：运维口吻、命令用 bash 代码块、解释精炼 */
const DEFAULT_SYSTEM_PROMPT =
  '你是一名资深 Linux 运维工程师。回答使用简体中文，精炼直接。' +
  '需要执行命令时用 ```bash 代码块给出可直接复制的命令，一条命令只做一件事。' +
  '涉及破坏性操作（删除、重启、覆盖配置）时先说明风险。'

/** 单次请求超时（毫秒） */
const REQUEST_TIMEOUT_MS = 30000
/** 错误信息回显截断长度 */
const ERROR_MAX_LEN = 300

/**
 * AI 运维助手服务：
 * - 调用户自己配置的 OpenAI 兼容端点（/chat/completions），非流式，结果经 'ai:result' 事件回推
 * - API Key 明文只在主进程出现（aiKeyStore DPAPI 加密落盘），渲染层只见 hasKey
 * - 不自动执行任何命令：回答里的代码块由渲染层"插入终端"（不带回车）由用户确认
 */
class AiService {
  /** 事件推送（ipc 层注入） */
  emit: ((topic: string, payload: unknown) => void) | null = null

  /** 保存 AI 配置（设置字段 + 可选更新/清除 API Key） */
  saveConfig(req: AiConfigSaveRequest): AiStatus {
    const result = configStore.mutate((data) => {
      data.settings = {
        ...data.settings,
        aiEnabled: req.enabled,
        aiBaseUrl: req.baseUrl.trim(),
        aiModel: req.model.trim(),
        aiSystemPrompt: req.systemPrompt
      }
    })
    if (req.clearApiKey) aiKeyStore.clear()
    else if (req.plainApiKey) aiKeyStore.set(req.plainApiKey)
    return { hasKey: aiKeyStore.has() }
  }

  /** 当前 AI 状态（是否已配置密钥） */
  status(): AiStatus {
    return { hasKey: aiKeyStore.has() }
  }

  /** 单轮问答（结果以事件回推，不抛错） */
  async chat(req: AiChatRequest): Promise<void> {
    const reply = (content: string, ok: boolean, error?: string): void => {
      const ev: AiChatResultEvent = { requestId: req.requestId, content, ok, error }
      this.emit?.('ai:result', ev)
    }
    try {
      const settings = configStore.getAll().settings
      if (!settings.aiEnabled) return reply('', false, 'AI 助手未启用（在 设置 → AI 中开启）')
      if (!settings.aiBaseUrl || !settings.aiModel) return reply('', false, '未配置端点地址或模型名（设置 → AI）')
      const key = aiKeyStore.get()
      if (!key) return reply('', false, '未配置 API Key（设置 → AI）')
      const content = await this.request({ ...settings }, key, req)
      reply(content, true)
    } catch (e) {
      reply('', false, String(e instanceof Error ? e.message : e).slice(0, ERROR_MAX_LEN))
    }
  }

  /** 拼消息并调端点（fetch 非流式） */
  private async request(
    settings: { aiBaseUrl: string; aiModel: string; aiSystemPrompt: string },
    key: string,
    req: AiChatRequest
  ): Promise<string> {
    const system = settings.aiSystemPrompt.trim() || DEFAULT_SYSTEM_PROMPT
    let user: string
    if (req.mode === 'explain') {
      const selection = (req.selection ?? '').trim()
      if (!selection) throw new Error('缺少要解释的文本')
      user = `请解释下面这段终端内容/报错，说明原因并给出修复命令（命令用 bash 代码块）：\n\n${selection}`
    } else {
      const question = (req.question ?? '').trim()
      if (!question) throw new Error('缺少需求描述')
      user = `请给出在 Linux 服务器上完成以下需求的命令（命令用 bash 代码块）：\n\n${question}`
    }
    if (req.includeOsInfo && req.serverId) {
      const info = await this.collectOsInfo(req.serverId).catch(() => '')
      if (info) user += `\n\n[目标服务器系统信息]\n${info}`
    }
    const url = `${settings.aiBaseUrl.replace(/\/+$/, '')}/chat/completions`
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: settings.aiModel,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user }
        ],
        stream: false
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    })
    if (!resp.ok) {
      const text = (await resp.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, ERROR_MAX_LEN)
      throw new Error(`API 返回 ${resp.status}${text ? `：${text}` : ''}`)
    }
    const json = (await resp.json()) as {
      choices?: Array<{ message?: { content?: string } }>
    }
    const content = json.choices?.[0]?.message?.content
    if (!content) throw new Error('API 返回内容为空')
    return content
  }

  /** 采集目标服务器系统信息（uname -a，5 秒超时；不主动发起连接） */
  private async collectOsInfo(serverId: string): Promise<string> {
    if (connectionManager.getStatus(serverId) !== 'connected') return ''
    const client = await connectionManager.ensure(serverId)
    return new Promise<string>((resolve) => {
      const timer = setTimeout(() => resolve(''), 5000)
      client.exec('uname -a', (err, stream) => {
        if (err) {
          clearTimeout(timer)
          resolve('')
          return
        }
        let out = ''
        stream.on('data', (d: Buffer) => (out += d.toString('utf8')))
        stream.stderr?.on('data', () => undefined)
        stream.on('close', () => {
          clearTimeout(timer)
          resolve(out.trim().slice(0, 500))
        })
      })
    })
  }
}

export const aiService = new AiService()
