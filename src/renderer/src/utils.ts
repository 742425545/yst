import type { EventEnvelope, EventTopic } from '@shared/types'
import type { EventPayloadMap } from './env.d'

/**
 * 类型化事件订阅：window.api.onEvent 的过滤封装。
 * 返回取消订阅函数。
 */
export function onAppEvent<T extends EventTopic>(
  topic: T,
  cb: (payload: EventPayloadMap[T]) => void
): () => void {
  return window.api.onEvent((env: EventEnvelope) => {
    if (env.topic !== topic) return
    try {
      cb(env.payload as EventPayloadMap[T])
    } catch (e) {
      // 单个订阅者回调异常不能打断同主题其它监听器
      console.error(`事件处理异常（${topic}）`, e)
    }
  })
}

/** 字节数格式化：1234567 -> 1.2 MB */
export function formatBytes(n: number): string {
  if (!Number.isFinite(n)) return '-'
  if (n < 1024) return `${n} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let v = n / 1024
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v.toFixed(v >= 100 ? 0 : 1)} ${units[i]}`
}

/** 速率格式化：字节数/秒 -> 1.2 MB/s */
export function formatSpeed(bytesPerSec: number): string {
  return `${formatBytes(bytesPerSec)}/s`
}

/** 时间戳 -> 本地时间字符串 */
export function formatTime(ts: number): string {
  if (!ts) return '-'
  const d = new Date(ts)
  const p = (x: number): string => String(x).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/** 运行时长秒 -> 3天 04:12:30 */
export function formatUptime(sec: number): string {
  const d = Math.floor(sec / 86400)
  const h = Math.floor((sec % 86400) / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = Math.floor(sec % 60)
  const p = (x: number): string => String(x).padStart(2, '0')
  return d > 0 ? `${d}天 ${p(h)}:${p(m)}:${p(s)}` : `${p(h)}:${p(m)}:${p(s)}`
}

/** 相对时间：时间戳 -> 刚刚 / N 分钟前 / N 小时前 / N 天前 / M/D（超一个月，短格式防列宽溢出） */
export function timeAgo(ts: number): string {
  if (!ts) return '—'
  const diff = Date.now() - ts
  if (diff < 0) return '—'
  const min = Math.floor(diff / 60000)
  if (min < 1) return '刚刚'
  if (min < 60) return `${min} 分钟前`
  const h = Math.floor(min / 60)
  if (h < 24) return `${h} 小时前`
  const d = Math.floor(h / 24)
  if (d < 30) return `${d} 天前`
  const t = new Date(ts)
  return `${t.getMonth() + 1}/${t.getDate()}`
}
