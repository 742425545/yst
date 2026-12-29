// 打包后校验：修正并检查 Windows 安装包的完整性级别，
// 防止工作区继承的 Low 标签让安装器以低权限运行、导致安装失败。
// 非管理员会话无权限改写完整性标签时，退化为只读校验（确认没有 Low 标签即可）。
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

if (process.platform !== 'win32') process.exit(0)

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const releaseDir = join(root, 'release')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const installer = join(releaseDir, `YSTerm-Setup-${pkg.version}.exe`)
const icacls = (args) => execFileSync('icacls', args, { encoding: 'utf8' })

if (!existsSync(releaseDir)) {
  console.error('[release-check] 未找到 release 目录，请先打包')
  process.exit(1)
}
if (!existsSync(installer)) {
  console.error(`[release-check] 未找到安装包：${installer}`)
  process.exit(1)
}

// 收集全部 exe：它们若带 Low 标签，Windows 会以低权限启动
const exes = []
function collectExes(dir) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) collectExes(full)
    else if (name.toLowerCase().endsWith('.exe')) exes.push(full)
  }
}
collectExes(releaseDir)

// 先把 release 目录及子项统一为 Medium，再逐个 exe 显式覆写：
// 目录 /T 只对继承来的标签生效，被显式标成 Low 的文件需要单独设置。
// 非管理员会话可能无权改标签（Access denied），此时继续做只读校验。
let aclWriteFailed = false
try {
  icacls([releaseDir, '/setintegritylevel', '(OI)(CI)M', '/T'])
  for (const file of exes) icacls([file, '/setintegritylevel', 'M'])
} catch (e) {
  aclWriteFailed = true
  console.warn('[release-check] 无权限修改完整性级别（非管理员会话），改为只读校验')
}

// 校验所有 exe 不再带 Low 标签，仍为 Low 则禁止发布
const bad = exes.filter((file) => /Low Mandatory Level/i.test(icacls([file])))
if (bad.length) {
  console.error('[release-check] 以下文件仍为 Low 完整性级别，禁止发布：\n' + bad.join('\n'))
  process.exit(1)
}
console.log(
  `[release-check] 完整性级别正常${aclWriteFailed ? '（未修改 ACL）' : ''}，可发布：${installer}`
)
