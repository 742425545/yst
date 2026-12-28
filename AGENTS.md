# YSTerm 工作区说明

YSTerm：Windows 运维终端客户端（Electron + Vue 3），SSH 终端 + SFTP + 端口转发 + 监控 + 快速部署 + Nginx 可视化配置。纯本地应用、零后端；GitHub 公开源（`main` 分支，https://github.com/742425545/yst ），本地 `master` 分支开发、Gitee 同步。发布到 GitHub 一律用全新初始提交（不含历史），作者身份只用 `742425545 <742425545@users.noreply.github.com>`，任何真实邮箱不得进公开提交。

## 常用命令

```bash
npm run dev          # 开发模式（dev server，热更新）
npm run build        # 构建 out/ 产物
npm run start        # preview 模式跑构建产物（file://，不依赖 dev server）
npm run typecheck    # vue-tsc（渲染层）+ tsc（主进程），两套 tsconfig
npm test             # vitest 单测（nginx 解析器、部署工具等纯逻辑模块）
npm run dist         # 打 NSIS 安装包到 release/（仅用户明确要求时才打包）
```

改动交付前跑 `npm run build` 验证 + `npm run start` 预览；提交前跑 `typecheck && test`。

打包注意（本机环境坑）：
- Electron 二进制下载走 GitHub 会超时，须设 `ELECTRON_MIRROR=https://cdn.npmmirror.com/binaries/electron/`
- 先清掉 `release/` 里旧版本 exe/blockmap，避免误传旧包

## 目录结构

```
src/shared/     主/渲染进程共享：types.ts（IPC 契约，890 行全中文注释）、deploy-utils.ts
src/main/       主进程：index/ipc/window/splash、services/（各业务服务）、store/（落盘）、e2e.ts
src/preload/    contextBridge（window.api，渲染层唯一 IPC 入口）
src/renderer/   Vue 3 + Pinia + Naive UI + xterm.js：layouts / views / stores / components
scripts/        mock_sshd.py（paramiko 本地 mock SSH 服务器）+ mock-sftp-root-* 测试数据
tests/          vitest 单测
```

路径别名：`@shared` → `src/shared`（main/preload/renderer 三段都配了）；`@` → `src/renderer/src`。

## 架构边界（改动必读）

- **三进程铁律**：渲染层无 Node 能力，只经 `window.api`（contextBridge）与主进程通信；所有敏感操作（解密凭据、ssh2）只在主进程。
- **IPC 契约**：新增通道一律先在 `src/shared/types.ts` 定义实体对象（字段带中文注释）；出入参超过 2 个禁止裸 Map——这是仓库既有约定。事件推送统一走 `app:event` 通道（EventEnvelope 信封），在 `ipc.ts` 的 `registerIpc()` 注册。
- **连接池**：`connection-manager` 每台服务器只建一条 ssh2 Client，终端 / SFTP / 监控 / 隧道全部复用多通道。新功能不要另开连接。
- **凭据安全**：密码等敏感字段经 DPAPI（safeStorage）加密后落盘，明文不出主进程（密码库填充由主进程直写终端会话）。
- **服务分层**：主进程业务逻辑在 `services/`，持久化在 `store/`（config.json + 凭据密文 + 部署历史），`ipc.ts` 只做路由装配。

## 端到端自测（SSH 功能必须过）

```bash
python scripts/mock_sshd.py &            # 默认 127.0.0.1:2222，账号 test / test123
YST_E2E=1 npm run start                  # 11 项自测跑完自动退出，结果打控制台
# 跳板机链路需第二实例：
MOCK_PORT=2223 MOCK_USER=test2 MOCK_PASS=test456 python scripts/mock_sshd.py &
```

E2E 使用独立的 `config.e2e.json`（`YST_E2E=1` 时 ConfigStore 自动切换），不会碰真实配置——曾两次因共用 config.json 毁掉用户服务器列表，物理隔离是硬性设计，改 config-store 时不得回退此行为。跑 E2E 前后仍应核对 `%APPDATA%/ysterm/config.json` 的服务器列表未被污染。本机若有 EDR 拦回环连接，mock sshd 只能认证不能开 shell——是环境限制，不是代码缺陷（node 连 mock sshd 本身可用，被拦的是 node 监听端口的入站）。

## 本机环境坑

- dev server 固定 5199 端口绑 127.0.0.1（5173 被其它软件劫持 + Node 24 下 vite 默认只绑 IPv6）。
- ssh2 等依赖经 `externalizeDepsPlugin` 保持 require，不打进产物。
- 仅支持 Windows（DPAPI 凭据、NSIS 打包）。
- 启动链路（splash/启动动画）用户已回退过改动并明确不用管，勿主动重构。

## UI 约定

整体风格：简约白色（用户明确偏好），Naive UI 组件库。改 UI 前用构建产物 + 模拟 `window.api` 起静态服务，Playwright 看真实渲染效果再交付。
