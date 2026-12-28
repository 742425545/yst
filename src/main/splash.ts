/**
 * 启动闪屏（Splash）HTML：主窗口加载期间先显示的轻量画面。
 * 用 data URL 内联加载，不依赖任何外部资源与网络，保证瞬时显示。
 */
export const SPLASH_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body {
    width: 100vw; height: 100vh;
    background: #16181dee;
    border-radius: 14px;
    border: 1px solid #2a2e36;
    display: flex; flex-direction: column;
    align-items: center; justify-content: center;
    gap: 26px;
    font-family: 'Segoe UI', 'Microsoft YaHei', sans-serif;
    overflow: hidden;
    user-select: none;
  }
  /* 品牌图形：终端提示符 + 光标条 */
  .logo {
    display: flex; align-items: center; gap: 14px;
  }
  .prompt {
    width: 64px; height: 46px; position: relative;
  }
  .prompt::before, .prompt::after {
    content: ''; position: absolute; left: 6px;
    width: 34px; height: 9px; border-radius: 5px;
    background: linear-gradient(90deg, #2f9e6a, #3fd1c7);
  }
  .prompt::before { top: 6px; transform: rotate(38deg); transform-origin: left center; }
  .prompt::after  { bottom: 6px; transform: rotate(-38deg); transform-origin: left center; }
  .cursorbar {
    width: 13px; height: 46px; border-radius: 5px;
    background: linear-gradient(180deg, #3fd1c7, #2f9e6a);
    animation: blink 1.1s steps(1) infinite;
  }
  @keyframes blink { 50% { opacity: 0.15; } }
  .brand {
    font-size: 40px; font-weight: 700; letter-spacing: 1px;
    background: linear-gradient(90deg, #2f9e6a, #3fd1c7, #a8f0ea, #3fd1c7, #2f9e6a);
    background-size: 300% 100%;
    -webkit-background-clip: text; background-clip: text; color: transparent;
    animation: flow 6s linear infinite;
  }
  @keyframes flow { to { background-position: 300% 0; } }
  .author {
    font-size: 13px; color: #6b7280; letter-spacing: 1px; margin-top: -12px;
  }
  .status {
    display: flex; align-items: center; gap: 8px;
    font-size: 13px; color: #9aa0ab;
  }
  .dots { display: inline-flex; gap: 5px; }
  .dots i {
    width: 6px; height: 6px; border-radius: 50%; background: #36ad6a;
    animation: jump 1.2s ease infinite;
  }
  .dots i:nth-child(2) { animation-delay: 0.15s; }
  .dots i:nth-child(3) { animation-delay: 0.3s; }
  @keyframes jump { 30% { transform: translateY(-5px); opacity: 0.5; } }
</style>
</head>
<body>
  <div class="logo">
    <div class="prompt"></div>
    <div class="cursorbar"></div>
    <div class="brand">YSTerm</div>
  </div>
  <div class="author">by Yangyao</div>
  <div class="status"><span class="dots"><i></i><i></i><i></i></span>正在启动…</div>
</body>
</html>`
