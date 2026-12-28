# YSTerm

![License](https://img.shields.io/badge/License-MIT-blue)
![Release](https://img.shields.io/github/v/release/742425545/yst)
![Platform](https://img.shields.io/badge/Platform-Windows_10%2B-0078D6)
![Electron](https://img.shields.io/badge/Electron-45-9FEAF9)
![Vue](https://img.shields.io/badge/Vue-3-42b883)

**免费开源的 Windows 运维终端客户端** —— SSH 终端、SFTP 文件传输、端口转发、服务器监控、批量执行、快速部署、Docker 与 Nginx 可视化管理，一站式覆盖日常运维需求。

纯本地应用：零后端、零注册、零数据上报，所有配置本地落盘；凭据经 Windows DPAPI 加密存储，明文永不落盘。采用 [MIT 协议](LICENSE)，可自由使用、修改与商用。

## 界面预览

**分屏终端**：一个标签切多窗格，`Ctrl+Alt+B` 同步输入，一次敲键盘多台机器一起执行

![分屏终端](terminal-split.png)

**快速部署**：本地命令 / 上传 / 远程命令 / 启动探针四类步骤自由编排，时间线可视化、失败即停、可中途取消

![快速部署](deploy-center.png)

**Docker 可视化管理**：容器 / 镜像 / 卷 / 网络四面板，启停、日志、Inspect、一键还原 `docker run`

![Docker 管理](docker-manager.png)

| 远程文件在线编辑 | 资源阈值告警 |
| --- | --- |
| ![远程文件在线编辑](remote-editor.png) | ![资源阈值告警](settings-alert.png) |

## 核心特性

- **多标签 + 分屏 SSH 终端**：WebGL 渲染、多窗格自由分屏、同步输入（Ctrl+Alt+B）、断线自动重连、终端内搜索
- **快速部署**：增量 / 镜像 / 自定义方案，本地命令、上传、远程命令、启动探针四类步骤编排，时间线回放
- **Docker / Nginx 可视化管理**：容器 / 镜像 / 网络 / 卷一屏管理；Nginx 指令树表单编辑 + 安全保存链
- **可视化 SFTP**：拖拽上传、多选下载、流水线并发传输，支持 Zmodem（`rz` / `sz`）与远程文件在线编辑
- **批量执行与服务器监控**：多台服务器批量下发命令；CPU、内存、磁盘、网卡速率零依赖采集 + 阈值告警
- **密码库**：DPAPI 加密保管常用密码，终端内 `Alt+P` 快捷填充，明文不经过渲染层

## 功能特性

### 连接与会话

| 模块 | 说明 |
| --- | --- |
| 服务器管理 | 分组树、搜索、密码/私钥两种认证；跳板机链式连接（等价 `ssh -J`，支持多级，测试连接同样走链）；可导入 Xshell（.xsh）/ FinalShell（connections.json）会话；内置 ed25519 / RSA 密钥对生成 |
| SSH 终端 | xterm.js + WebGL 渲染，多标签；每台服务器一条连接复用多通道；心跳保活、断线自动重连并恢复会话；Ctrl+Shift+C/V 复制粘贴、右键复制/粘贴、Ctrl+F 终端内搜索；多套内置配色主题 |
| 分屏与同步输入 | 终端标签内自由分屏多窗格（左右 / 上下）；`Ctrl+Alt+B` 开关同步输入，一次敲键盘同发给本标签全部窗格——批量操作多台同类机器时省去来回切换 |
| 命令面板 | 全局快速跳转：服务器、已开标签、部署方案、日志路径一键直达；设置 / 主题 / 工具箱 / AI 助手等常用动作即选即用 |
| 密码库 | 常用密码统一保管（DPAPI 加密落盘）；终端内 `Alt+P` 唤出快捷填充面板，搜索、↑↓ 选择、回车填充——主进程解密后直接写入终端，明文不经过渲染层 |
| 快速命令 | 终端标签下方自定义快捷按钮（设置里维护），支持 `{参数}` 占位符发送前回填，一条命令可配多步骤串行执行 |

### 快速部署

| 模块 | 说明 |
| --- | --- |
| 部署方案 | 本地命令 / 上传 / 远程命令 / 启动探针四类步骤自由编排，独立启停、可拖拽排序；搜索 / 分组 / 复制方案，配置缺项黄标显性提示、一键定位 |
| 上传步骤 | 复用 SFTP 流水线（128KB 块 × 16 并发在途），目录递归；文件支持「固定文件」或「部署时现选」（每次部署弹窗选包，自动记住上次位置） |
| 占位符 | 远程命令支持 `{remoteFile}` `{fileName}` `{date}` `{time}`，含 `{fileName}` 的步骤对多上传包逐个展开执行；常驻「插入变量」一键填入 |
| 跳板机场景 | 远程步骤支持多服务器串行执行；目标可手填内网主机名经主服务器 ssh 中转（包无需进内网） |
| 启动探针 | 轮询直到服务就绪（退出码 0），可配间隔 / 超时；内置日志关键词 / HTTP 健康检查 / 容器状态常用预设一键填入 |
| 运行与回放 | 实时时间线 + 步骤日志（stdout/stderr、上传进度、耗时），失败即停、可中途取消；每方案持久化最近一次运行，重启后仍可回放时间线与日志 |

### 文件传输

| 模块 | 说明 |
| --- | --- |
| SFTP 文件管理 | 面包屑导航、拖拽上传（文件/文件夹）、多选下载/删除、重命名、新建文件夹；流水线传输引擎，实时速度/进度/取消 |
| 远程文件编辑 | SFTP 面板直接打开远程文本文件在线编辑，保存写回服务器 |
| 目录跟随 | 终端里 `cd` 切换目录，SFTP 面板自动跟随到当前目录（OSC 7 / 窗口标题 / 命令解析三路保底） |
| Zmodem | 终端里直接 `rz`（弹文件选择上传）/ `sz`（自动落到默认下载目录，重名加序号） |

### 批量与自动化

| 模块 | 说明 |
| --- | --- |
| 批量执行 | 勾选多台服务器批量下发同一条命令，逐台实时状态（成功 / 失败 / 超时）与输出，可配超时；执行结束自动清理临时连接 |
| 日志跟踪 | 多会话同时跟踪（tail）远程日志文件，实时滚动；可从 SFTP 右键「打开日志跟踪」或命令面板带路径直达 |

### 运维工具

| 模块 | 说明 |
| --- | --- |
| Docker 管理 | 容器 / 镜像 / 网络 / 卷四面板：启停、删除、日志、Inspect、CPU / 内存实时统计；由容器 Inspect 结果一键还原 `docker run` 启动命令；容器退出系统通知 |
| Nginx 可视化配置 | 主机部署 / Docker 容器（挂载式）两种模式；环境检测（版本 + conf.d 目录推荐）；配置解析为指令树表单化编辑，无法保真解析时自动降级文本编辑；保存走安全链：外部改动检查 → 自动备份 → 写入 → `nginx -t` → 失败自动回滚；备份列表一键回滚；在线校验 / 重载 |
| 端口转发 | 本地转发（出站）与远程转发（入站），可随连接自动启动，实时连接数显示 |
| 服务器监控 | CPU / 内存 / Swap / 负载 / 磁盘 / 网卡速率，纯 `/proc` + `df` 采集，服务器零依赖、无侵入；CPU / 内存 / 磁盘阈值告警，超阈值弹系统通知（同项持续超限不重复打扰） |
| AI 助手 | 接 OpenAI 兼容接口，端点 / 模型 / API Key 全部本机自配（Key 经 DPAPI 加密落盘，不出主进程）；回答分段渲染，bash 代码块可一键复制或直接写入当前终端执行 |
| 小工具箱 | 时间戳转换、JSON 美化 / 压缩、URL / Base64 编解码（UTF-8 安全）、cron 下次执行时间、随机密码生成、文本行级 Diff |

## 下载安装

从 [Releases](https://github.com/742425545/yst/releases) 下载最新的 `YSTerm-Setup-x.x.x.exe`，双击安装即可。

> 安装包未做代码签名，首次运行如遇 Windows SmartScreen 提示，选择「更多信息 → 仍要运行」。

## 从源码构建

环境要求：Windows、Node.js ≥ 20、Python 3（仅端到端自测需要）。

```bash
git clone https://github.com/742425545/yst.git
cd yst
npm install
npm run dist       # 产出 NSIS 安装包到 release/
```

> 国内网络 `electron` 二进制下载慢或超时，可先设置镜像：
> `set ELECTRON_MIRROR=https://cdn.npmmirror.com/binaries/electron/`（PowerShell 用 `$env:ELECTRON_MIRROR="..."`）

不想安装也可以免安装运行：`npm run build && npm run start`。

## 开发

```bash
npm install        # 安装依赖
npm run dev        # 开发模式（vite dev server，支持热更新）
npm run build      # 构建 out/ 产物
npm run start      # 以 preview 模式运行构建产物（file:// 加载，不依赖 dev server）
npm run dist       # 打 NSIS 安装包到 release/
npm run typecheck  # 类型检查（主进程 + 渲染进程）
npm test           # vitest 单测（nginx 解析器、部署工具等纯逻辑模块）
```

### 端到端自测

仓库自带一个 paramiko 实现的本地 mock SSH 服务器，配合主进程内置的 E2E 自测
（覆盖连接 / 终端 / SFTP 上下传 / 监控 / 转发 / 删除等，跑完自动退出）：

```bash
pip install paramiko
python scripts/mock_sshd.py &     # 账号 test / test123
YST_E2E=1 npm run start           # 结果打印到控制台
```

需要覆盖跳板机链路时，再起一个第二实例即可：`MOCK_PORT=2223 MOCK_USER=test2 MOCK_PASS=test456 python scripts/mock_sshd.py &`。E2E 全程使用独立的 `config.e2e.json`，不会碰真实配置。

> 注：若本机部署了拦截本地回环连接的终端管控软件（EDR），mock sshd 可能只能完成连接认证、无法开启 shell 通道，属环境限制而非缺陷。

## 技术栈

Electron · Vue 3 · Pinia · Naive UI · xterm.js · ssh2 —— 纯本地应用，无任何服务端依赖。

## 安全设计

- **凭据加密**：服务器密码、密码库条目、AI API Key 均经 Windows DPAPI（Electron safeStorage）加密后落盘，密文仅当前系统用户可解
- **明文不出主进程**：密码库填充由主进程解密后直接写入终端会话，渲染层全程接触不到明文
- **Nginx 保存安全链**：写入前检查文件是否被外部修改，自动备份，`nginx -t` 校验失败自动回滚原文，误操作不炸线上
- **最小暴露面**：渲染层仅通过 contextBridge 暴露的 `window.api` 与主进程通信，Node 能力不进页面

## 目录结构

```
src/
├─ shared/                # 主/渲染进程共享
│  ├─ types.ts            # 共享类型（IPC 契约，全中文注释）
│  └─ deploy-utils.ts     # 部署占位符/路径等纯函数（有单测）
├─ main/                  # 主进程
│  ├─ index.ts / ipc.ts / splash.ts   # 入口、IPC 路由、启动闪屏
│  ├─ services/           # connection-manager（连接池）、terminal / sftp / zmodem /
│  │                      # forward / monitor / nginx（parser+service）/ deploy /
│  │                      # batch（批量执行）/ log（日志跟踪）/ docker / ai /
│  │                      # import（会话导入）/ keypair（密钥生成）
│  ├─ store/              # config.json 持久化 + DPAPI 凭据加密 + 部署历史落盘
│  └─ e2e.ts              # 环境变量触发的端到端自测
├─ preload/index.ts       # contextBridge（window.api）
└─ renderer/src/          # Vue 3 + Pinia + Naive UI + xterm.js
   ├─ layouts/            # 左侧服务器栏 + 顶部标签栏 + 底部状态栏/传输抽屉
   ├─ views/              # servers / terminal（分屏）/ sftp / batch / logs / docker /
   │                      # monitor / forward / deploy / settings
   └─ components/         # CredentialManager / PasswordPrompt / NginxManager /
                          # AiAssistant / CommandPalette / ToolboxDrawer 等弹层组件
```

> `scripts/ui-preview/mock-api.js` 是界面自查用的 `window.api` 模拟实现（README 截图即由它驱动构建产物渲染生成），`scripts/mock_sshd.py` 是端到端自测的 mock SSH 服务器。

## 贡献

欢迎通过 Issue 反馈问题、提出功能建议；PR 请先跑通 `npm run typecheck && npm test`。

## 许可证

[MIT](LICENSE) © 2026 YSTerm contributors

第三方组件许可声明见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。

---

by Yangyao
