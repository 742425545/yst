/**
 * zmodem.js 的环境类型声明（无官方类型，声明用到的最小接口集）。
 * 本文件必须是纯环境声明（顶层不出现 export/import），
 * 否则 declare module 会被当成模块补丁而失效。
 */
declare module 'zmodem.js' {
  /** Zmodem 文件传输会话（发送方或接收方） */
  export interface ZmodemSession {
    /** 会话角色：send=我方发送，receive=我方接收 */
    readonly type: 'send' | 'receive'
    /** 设置协议输出通道（发往对端的字节） */
    set_sender(fn: (octets: number[]) => void): void
    /** 喂入对端发来的字节 */
    consume(bytes: number[] | Uint8Array): void
    /** 会话是否已结束 */
    has_ended(): boolean
    /** 中止会话 */
    abort(): void
    /** 接收方：发送 ZRINIT 启动会话 */
    start?(): Promise<unknown>
    /** 发送方：发出文件报价，接收方接受后返回传输句柄 */
    send_offer?(params: {
      /** 文件名（basename） */
      name: string
      /** 文件大小（字节） */
      size: number
      /** 修改时间（秒级时间戳） */
      mtime?: number
    }): Promise<ZmodemTransfer | undefined>
    /** 发送方：优雅收尾（ZFIN） */
    close?(): Promise<unknown>
    /** 注册事件：offer/garbage/session_end/receive */
    on(event: string, cb: (...args: never[]) => void): void
  }

  /** 发送方的单个文件传输句柄 */
  export interface ZmodemTransfer {
    /** 发送一块数据 */
    send(bytes: Uint8Array): void
    /** 结束本文件，返回接收方确认的 Promise */
    end(bytes?: Uint8Array): Promise<unknown>
  }

  /** 接收方的单个文件报价 */
  export interface ZmodemOffer {
    /** 接收文件内容；on_input 为每块到达的回调，返回完成 Promise */
    accept(opts?: { on_input?: (payload: Uint8Array) => void }): Promise<unknown>
    /** 拒绝本文件 */
    skip(): Promise<unknown>
    /** 拒绝并中止本次报价 */
    abort?(): void
    /** 文件详情：name/size/mtime 等 */
    get_details(): { name: string; size: number; mtime: Date }
  }

  /** Sentry 检测结果：confirm 返回会话，deny 发送中止序列 */
  export interface ZmodemDetection {
    /** 我方角色（zmodem.js 实际 API；注意没有 session_type 字段） */
    get_session_role(): 'send' | 'receive'
    /** 确认建立会话 */
    confirm(): ZmodemSession
    /** 拒绝（对方发起的传输） */
    deny(): void
  }

  /** 字节流哨兵：检测/路由 Zmodem 会话与普通终端输出 */
  export interface ZmodemSentry {
    /** 喂入对端字节流（活跃会话自动路由） */
    consume(bytes: number[] | Uint8Array): void
  }

  /** 哨兵构造器 */
  export const Sentry: new (opts: {
    /** 非协议字节（终端输出）回调 */
    to_terminal: (octets: number[]) => void
    /** 检测到 Zmodem 起始 */
    on_detect: (detection: ZmodemDetection) => void
    /** 检测被撤销（起始序列后跟了非协议数据） */
    on_retract: () => void
    /** 向对端发送字节（写 SSH 通道） */
    sender: (octets: number[]) => void
  }) => ZmodemSentry
}
