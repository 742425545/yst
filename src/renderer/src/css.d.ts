// 样式文件副作用导入声明（纯环境声明文件，顶层不放 import/export）
declare module '*.css' {
  const css: string
  export default css
}
