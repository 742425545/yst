<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import {
  NButton,
  NInput,
  NModal,
  NRadioButton,
  NRadioGroup,
  NSelect,
  NSwitch,
  useDialog,
  useMessage
} from 'naive-ui'
import type {
  NginxBackupItem,
  NginxConfFile,
  NginxDeployMode,
  NginxInstance,
  NginxDirectiveLite
} from '@shared/types'
import { quoteNginxArg, tokenizeNginxArgs } from '@shared/nginx-quote'

import { useAppStore } from '../stores/app'

const appStore = useAppStore()

const props = defineProps<{ show: boolean; serverId: string }>()
const emit = defineEmits<{ (e: 'update:show', v: boolean): void }>()

const message = useMessage()
const dialog = useDialog()

// ============ 顶部：实例与环境（自动检测，不再手选部署方式） ============
/** 检测到的 nginx 实例（宿主机 + 容器） */
const instances = ref<NginxInstance[]>([])
/** 当前选中的实例 key（host / docker:容器名） */
const currentKey = ref('')
/** 手动补查的容器名（镜像名不规范时兜底，可选） */
const manualContainer = ref('')
const confDir = ref('/etc/nginx/conf.d')
/** 目录是否已就绪（检测带出；探测失败时经弹窗手动指定） */
const dirOk = ref(false)
/** 目录手动指定弹窗 */
const dirDlg = ref({ show: false, dir: '' })
const loading = ref(false)
/** 请求序号：快速切换实例/服务器时丢弃迟到的旧响应 */
let detectSeq = 0
let loadSeq = 0
let backupSeq = 0

/** 当前实例（检测前为空） */
const current = computed(() => instances.value.find((i) => i.key === currentKey.value) ?? null)
/** 当前实例的版本 */
const version = computed(() => current.value?.version ?? '')
/** 执行方式与容器名（校验/重载/保存按实例走） */
const curMode = computed<NginxDeployMode>(() => current.value?.mode ?? 'host')
const curContainer = computed(() => current.value?.containerName)

/** 实例下拉选项（区分宿主机与容器，带上镜像便于辨认） */
const instanceOptions = computed(() =>
  instances.value.map((i) => ({
    label:
      i.mode === 'host'
        ? `宿主机 · nginx/${i.version}`
        : `容器 ${i.containerName}${i.image ? `（${i.image}）` : ''} · nginx/${i.version}`,
    value: i.key
  }))
)

/** 切换实例：有未保存改动先确认，然后按新实例的目录重新加载 */
function onInstanceChange(key: string): void {
  if (key === currentKey.value) return
  void confirmDiscard('切换 nginx 实例').then(async (ok) => {
    if (!ok) return
    currentKey.value = key
    resetEditing()
    const inst = current.value
    if (inst?.confDir) {
      confDir.value = inst.confDir
      dirOk.value = true
      await load()
    } else {
      // 容器配置目录没挂载出来：给出明确原因，让用户指定宿主机上的目录
      dirOk.value = false
      message.warning(inst?.note ?? '该实例没有可读写的配置目录，请手动指定')
      dirDlg.value.dir = confDir.value
      dirDlg.value.show = true
    }
  })
}

/** 清空编辑态（切实例/重检测时用） */
function resetEditing(): void {
  files.value = []
  sel.value = null
  textFile.value = ''
  resetDrafts()
}

/**
 * 有未保存改动时确认是否放弃。返回 Promise<boolean>（无改动直接 true）。
 * 目标动作丢了改动就再也找不回，必须问一声。
 */
function confirmDiscard(action: string): Promise<boolean> {
  const names = Object.keys(dirty.value).filter((k) => dirty.value[k])
  if (!names.length) return Promise.resolve(true)
  return new Promise((resolve) => {
    dialog.warning({
      title: '未保存的修改',
      content: `${action}将丢弃 ${names.length} 个文件的未保存改动（${names.slice(0, 3).join('、')}${names.length > 3 ? ' 等' : ''}）。确定继续？`,
      positiveText: '放弃改动',
      negativeText: '取消',
      onPositiveClick: () => resolve(true),
      onNegativeClick: () => resolve(false),
      onClose: () => resolve(false)
    })
  })
}

/** 手动指定目录（探测失败兜底，弹窗确认） */
function openDirDlg(): void {
  dirDlg.value.dir = confDir.value
  dirDlg.value.show = true
}

async function confirmDir(): Promise<void> {
  if (!dirDlg.value.dir.trim()) return
  confDir.value = dirDlg.value.dir.trim()
  dirOk.value = true
  dirDlg.value.show = false
  await load()
}

/** 操作前置检查：nginx 环境是否已检测成功 */
function ensureEnv(): boolean {
  if (!version.value || !dirOk.value) {
    message.warning('还没有检测到 nginx 环境，请先点「检测 / 刷新」')
    return false
  }
  return true
}

/** 操作前置检查：服务器连接是否可用 */
function ensureConn(): boolean {
  const st = appStore.connStatus[props.serverId]
  if (st !== 'connected') {
    message.warning('服务器未连接，请先在左侧连接该服务器（或等待重连完成）')
    return false
  }
  return true
}

/** 手动检测（按钮触发；重新检测会覆盖编辑态，有未保存改动先确认） */
async function detect(): Promise<void> {
  if (!ensureConn()) return
  if (!(await confirmDiscard('重新检测'))) return
  const seq = ++detectSeq
  const serverId = props.serverId
  loading.value = true
  try {
    const r = await window.api.nginxDetect({
      serverId,
      mode: curMode.value,
      // 手动填了容器名就当补查目标（自动检测已覆盖绝大多数情况）
      containerName: manualContainer.value.trim() || undefined
    })
    if (seq !== detectSeq || serverId !== props.serverId || !props.show) return
    instances.value = r.instances ?? []
    for (const w of r.warnings ?? []) message.info(w, { duration: 4000 })
    if (!r.ok || !instances.value.length) {
      message.warning(r.error ?? '检测失败')
      return
    }
    // 单个实例自动选中；多个默认选第一个（顶部下拉可切换）
    const keep = instances.value.find((i) => i.key === currentKey.value)
    currentKey.value = (keep ?? instances.value[0]).key
    resetEditing()
    const inst = current.value!
    if (inst.confDir) {
      confDir.value = inst.confDir
      dirOk.value = true
      message.success(
        instances.value.length > 1
          ? `检测到 ${instances.value.length} 个 nginx 实例，当前：${instanceOptions.value.find((o) => o.value === inst.key)?.label}`
          : `检测到 nginx/${inst.version}`
      )
      await load()
    } else {
      dirOk.value = false
      message.warning(inst.note ?? '未探测到配置目录，请手动指定')
      dirDlg.value.dir = confDir.value
      dirDlg.value.show = true
    }
  } catch (e) {
    if (seq === detectSeq) message.error(`检测失败：${e instanceof Error ? e.message : String(e)}`)
  } finally {
    if (seq === detectSeq) loading.value = false
  }
}

// ============ 文件加载与编辑态 ============
const files = ref<NginxConfFile[]>([])
/** 编辑中的 AST（深拷贝自加载结果，key 为文件名） */
const editing = reactive<Record<string, NginxDirectiveLite[]>>({})
/** 文本降级模式的内容 */
const editingText = reactive<Record<string, string>>({})
const dirty = ref<Record<string, boolean>>({})
/** 文本降级模式当前查看的文件（sel 为 null 时用它，否则只能看第一个文件） */
const textFile = ref('')
/**
 * 表单输入框的本地草稿：输入期间以草稿为准、AST 同步更新。
 * 不能让输入框直接绑 computed 派生值——解析器会规范化（去尾空格、合并空格），
 * 回写的值一变，naive-ui 就会把刚敲的字符还原，表现为“打不进字/空格被吃”。
 */
const drafts = reactive<Record<string, string>>({})
/** 给 AST 节点分配稳定 id（列表 key / 草稿 key 都靠它，不能用内容当 key，否则输入一个字行就被重建） */
const uidMap = new WeakMap<object, number>()
let uidSeq = 0
function uid(obj: object): number {
  let id = uidMap.get(obj)
  if (!id) {
    id = ++uidSeq
    uidMap.set(obj, id)
  }
  return id
}
/** 取草稿（首次用 fallback 填充） */
function draft(key: string, fallback: string): string {
  return drafts[key] ?? fallback
}
/** 写草稿并执行同步动作 */
function onDraft(key: string, v: string, sync: () => void): void {
  drafts[key] = v
  sync()
}
function resetDrafts(): void {
  for (const k of Object.keys(drafts)) delete drafts[k]
}

/** 关闭弹窗或切换服务器时，把上一台的 nginx 环境与编辑态全部清掉（组件常驻，不清会串台） */
function resetAll(): void {
  loadSeq++
  detectSeq++
  backupSeq++
  instances.value = []
  currentKey.value = ''
  manualContainer.value = ''
  dirOk.value = false
  files.value = []
  sel.value = null
  textFile.value = ''
  dirty.value = {}
  saveDlg.value.show = false
  saveDlg.value.saving = false
  backupDlg.value.show = false
  backupDlg.value.loading = false
  dirDlg.value.show = false
  wizard.value.show = false
  for (const k of Object.keys(editing)) delete editing[k]
  for (const k of Object.keys(editingText)) delete editingText[k]
  for (const k of Object.keys(collapsedFiles.value)) delete collapsedFiles.value[k]
  for (const k of Object.keys(collapsedServers.value)) delete collapsedServers.value[k]
  resetDrafts()
}

// 组件在 MainLayout 里只挂载一次：换服务器必须重置，打开弹窗时重新检测加载（不复用旧缓存）
watch(
  () => props.serverId,
  () => {
    confDir.value = '/etc/nginx/conf.d'
    resetAll()
    if (props.show) void detect()
  }
)
watch(
  () => props.show,
  (v) => {
    if (!v) {
      // 关闭时清理进行中的请求与弹窗状态
      loadSeq++
      detectSeq++
      backupSeq++
      return
    }
    confDir.value = '/etc/nginx/conf.d'
    resetAll()
    void detect()
  }
)

/** 关闭弹窗（有未保存改动先确认） */
async function requestClose(): Promise<void> {
  if (await confirmDiscard('关闭配置编辑器')) emit('update:show', false)
}

async function load(): Promise<void> {
  const seq = ++loadSeq
  const serverId = props.serverId
  const mode = curMode.value
  const containerName = curContainer.value
  const dir = confDir.value
  loading.value = true
  try {
    const result = await window.api.nginxLoad({ serverId, mode, containerName, confDir: dir })
    if (seq !== loadSeq || serverId !== props.serverId || !props.show) return
    files.value = result
    for (const f of result) {
      if (f.ast) {
        editing[f.fileName] = JSON.parse(JSON.stringify(f.ast))
        delete editingText[f.fileName]
      } else {
        editingText[f.fileName] = f.content
        delete editing[f.fileName]
      }
      dirty.value[f.fileName] = false
    }
    // 默认全部折叠（文件多时一眼扫完，手动展开）
    for (const f of result) {
      collapsedFiles.value[f.fileName] = true
    }
    // 选中第一个可编辑节点（必须取 editing 里的副本，取 files[].ast 会改到基准、保存时丢失）
    sel.value = null
    textFile.value = ''
    resetDrafts()
    const first = result.find((f) => f.ast)
    if (first) {
      const servers = (editing[first.fileName] ?? []).filter((d) => d.name === 'server' && d.block)
      if (servers.length) selectNode(first.fileName, 'server', servers[0])
    }
  } catch (e) {
    if (seq === loadSeq && serverId === props.serverId) {
      // 加载失败清掉上一实例的编辑态，避免把旧文件按新实例参数保存
      resetEditing()
      files.value = []
      message.error(`加载失败：${String(e)}`)
    }
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

/** 当前激活文件名（结构化节点优先，其次用户点开的文本文件，再次第一个可编辑文件） */
const activeFile = computed(
  () =>
    sel.value?.fileName ??
    textFile.value ??
    [...files.value].sort((a, b) => (a.ast ? 0 : 1) - (b.ast ? 0 : 1) || a.fileName.localeCompare(b.fileName))[0]?.fileName ??
    ''
)
const activeConf = computed(() => files.value.find((f) => f.fileName === activeFile.value))

// ============ 左侧树与选中节点 ============
interface NodeRef {
  fileName: string
  kind: 'server' | 'upstream' | 'location'
  /** server/upstream 指令对象（location 时为其父 server） */
  parent?: NginxDirectiveLite
  /** 选中指令本体 */
  directive: NginxDirectiveLite
}
const sel = ref<NodeRef | null>(null)

/** 树折叠状态：文件级与 server 级（默认展开，点击切换，本地记忆） */
const collapsedFiles = ref<Record<string, boolean>>({})
const collapsedServers = ref<Record<string, boolean>>({})
function toggleFile(fileName: string): void {
  collapsedFiles.value[fileName] = !collapsedFiles.value[fileName]
}
function toggleServer(key: string): void {
  collapsedServers.value[key] = !collapsedServers.value[key]
}
/** server 树节点的折叠 key */
function srvKey(fileName: string, s: NginxDirectiveLite): string {
  return fileName + '#' + s.args.join() + '#' + (s.block?.find((d) => d.name === 'server_name')?.args?.[0] ?? '')
}

function selectNode(fileName: string, kind: NodeRef['kind'], directive: NginxDirectiveLite, parent?: NginxDirectiveLite): void {
  sel.value = { fileName, kind, directive, parent }
  textFile.value = ''
  resetDrafts()
}

/** 选中文本降级模式的文件（右侧独立于结构化选中态，避免总是显示第一个文件） */
function selectTextFile(fileName: string): void {
  sel.value = null
  textFile.value = fileName
  resetDrafts()
}

/** 树数据：文件 → server/location/upstream */
const tree = computed(() =>
  files.value.map((f): { fileName: string; textMode: boolean; servers: NginxDirectiveLite[]; upstreams: NginxDirectiveLite[] } => {
    const ast: NginxDirectiveLite[] | undefined = editing[f.fileName]
    const servers = (ast ?? []).filter((d) => d.name === 'server' && d.block)
    const upstreams = (ast ?? []).filter((d) => d.name === 'upstream' && d.block)
    return { fileName: f.fileName, textMode: !ast, servers, upstreams }
  })
)

// ============ 选中节点的表单模型 ============
/** location 表单模型（与 AST 同步） */
const locForm = computed(() => {
  const s = sel.value
  if (!s || s.kind !== 'location') return null
  const b = s.directive.block ?? []
  const get = (name: string): string => b.find((d) => d.name === name && !d.block)?.args.join(' ') ?? ''
  const headers = b.filter((d) => d.name === 'proxy_set_header').map((d) => d.args[0])
  return {
    path: s.directive.args.join(' '),
    kind: get('proxy_pass') ? 'proxy' : get('root') ? 'static' : 'other',
    proxyPass: get('proxy_pass'),
    root: get('root'),
    timeout: (b.find((d) => d.name === 'proxy_read_timeout')?.args?.[0] ?? '60').replace(/s$/, ''),
    // 精确判断：注释里含 "X-Real-IP"/"Upgrade" 不算开启（原来用 JSON.stringify 整块搜会误判）
    realIp: headers.includes('X-Real-IP'),
    websocket: headers.includes('Upgrade'),
    customs: b.filter((d) => CUSTOM_LOC_KEYS.has(d.name) === false && d.name !== 'location' && d.name !== '#tail').map((d) => d)
  }
})
/** location 中受表单管理的指令名（其余进"自定义指令"区） */
const CUSTOM_LOC_KEYS = new Set([
  'proxy_pass', 'root', 'proxy_read_timeout', 'proxy_connect_timeout', 'proxy_send_timeout',
  'proxy_set_header', 'proxy_http_version', 'index'
])

/** server 表单模型 */
const srvForm = computed(() => {
  const s = sel.value
  if (!s || s.kind !== 'server') return null
  const b = s.directive.block ?? []
  const listens = b.filter((d) => d.name === 'listen' && !d.block)
  return {
    serverName: b.find((d) => d.name === 'server_name')?.args.join(' ') ?? '',
    listen: listens[0]?.args[0] ?? '80',
    /** 每条 listen 的完整参数（按行编辑，支持 listen 80; listen 443 ssl; 多监听） */
    listens: listens.map((l) => l.args.join(' ')),
    // 任一 listen 带 ssl 即视为开了 HTTPS
    ssl: listens.some((l) => l.args.includes('ssl')),
    cert: b.find((d) => d.name === 'ssl_certificate')?.args[0] ?? '',
    customs: b
      .filter((d) => !['listen', 'server_name', 'ssl_certificate', 'location', 'include', '#tail'].includes(d.name) && !d.block)
      .map((d) => d)
  }
})

/** upstream 表单模型 */
const upsForm = computed(() => {
  const s = sel.value
  if (!s || s.kind !== 'upstream') return null
  const b = s.directive.block ?? []
  const servers = b.filter((d) => d.name === 'server')
  const strategy = b.find((d) => ['ip_hash', 'least_conn', 'least_time'].includes(d.name))?.name ?? 'round'
  return {
    name: s.directive.args[0] ?? '',
    strategy,
    nodes: servers.map((d) => {
      const addr = d.args[0] ?? ''
      const rest = d.args.slice(1).join(' ')
      return {
        addr,
        weight: /weight=(\d+)/.exec(rest)?.[1] ?? '1',
        maxFails: /max_fails=(\d+)/.exec(rest)?.[1] ?? '',
        failTimeout: /fail_timeout=([\w]+)/.exec(rest)?.[1] ?? '',
        down: d.args.includes('down'),
        /** 原指令对象（回写用） */
        directive: d
      }
    }),
    customs: b.filter((d) => d.name !== 'server' && d.name !== '#tail' && !['ip_hash', 'least_conn', 'least_time'].includes(d.name)).map((d) => d)
  }
})

/** 标记当前文件为已修改 */
function markDirty(): void {
  if (sel.value) dirty.value[sel.value.fileName] = true
}

// ============ 表单回写 ============
function setSingle(directives: NginxDirectiveLite[], name: string, ...args: string[]): void {
  const d = directives.find((x) => x.name === name && !x.block)
  if (d) d.args = args
  else directives.push({ name, args })
}
function removeByName(directives: NginxDirectiveLite[], name: string): void {
  const i = directives.findIndex((x) => x.name === name && !x.block)
  if (i >= 0) directives.splice(i, 1)
}

/** 表单托管的 proxy_set_header 键（表单只增删这几个，其余用户自己写的头必须原样保留） */
const MANAGED_HEADERS = ['X-Real-IP', 'X-Forwarded-For', 'Host', 'Upgrade', 'Connection']

/** location 表单变更回写 */
function applyLocForm(patch: { path?: string; kind?: string; proxyPass?: string; root?: string; timeout?: string; realIp?: boolean; websocket?: boolean }): void {
  const s = sel.value
  if (!s?.directive.block) return
  const b = s.directive.block
  if (patch.path !== undefined) s.directive.args = patch.path.trim().split(/\s+/).filter(Boolean)
  if (patch.kind === 'proxy' && patch.proxyPass !== undefined) {
    removeByName(b, 'root')
    setSingle(b, 'proxy_pass', patch.proxyPass)
  }
  if (patch.kind === 'static' && patch.root !== undefined) {
    removeByName(b, 'proxy_pass')
    setSingle(b, 'root', patch.root)
  }
  if (patch.timeout !== undefined) setSingle(b, 'proxy_read_timeout', `${patch.timeout}s`)
  // 真实 IP / WebSocket 对应的 proxy_set_header 集合：只重排托管的那几个头，
  // 用户自己写的 X-Forwarded-Proto / Authorization 等（同样在表单盲区里）不能顺手删掉
  const wantReal = patch.realIp ?? locForm.value?.realIp
  const wantWs = patch.websocket ?? locForm.value?.websocket
  b.filter((d) => d.name === 'proxy_set_header' && MANAGED_HEADERS.includes(d.args[0])).forEach((d) => directives_removeSetHeader(b, d.args[0]))
  if (wantReal) {
    addSetHeader(b, 'X-Real-IP', '$remote_addr')
    addSetHeader(b, 'X-Forwarded-For', '$proxy_add_x_forwarded_for')
    addSetHeader(b, 'Host', '$host')
  }
  if (wantWs) {
    setSingle(b, 'proxy_http_version', '1.1')
    addSetHeader(b, 'Upgrade', '$http_upgrade')
    addSetHeader(b, 'Connection', '"upgrade"')
  } else {
    // 关掉 WebSocket 时把表单加上的 1.1 也撤掉（用户自己配的 1.1 不在托管范围内无从分辨，保守不动）
    removeByName(b, 'proxy_http_version')
  }
  markDirty()
}
function directives_removeSetHeader(b: NginxDirectiveLite[], key: string): void {
  const i = b.findIndex((d) => d.name === 'proxy_set_header' && d.args[0] === key)
  if (i >= 0) b.splice(i, 1)
}
function addSetHeader(b: NginxDirectiveLite[], key: string, value: string): void {
  b.push({ name: 'proxy_set_header', args: [key, value] })
}

/** server 表单回写 */
function applySrvForm(patch: { serverName?: string; listen?: string; ssl?: boolean; cert?: string }): void {
  const s = sel.value
  if (!s?.directive.block) return
  const b = s.directive.block
  if (patch.serverName !== undefined) setSingle(b, 'server_name', ...patch.serverName.trim().split(/\s+/).filter(Boolean))
  const listens = b.filter((x) => x.name === 'listen' && !x.block)
  if (patch.listen !== undefined) {
    const args = tokenizeNginxArgs(patch.listen)
    const first = listens[0]
    if (!first) b.push({ name: 'listen', args: args.length ? args : ['80'] })
    else first.args = args.length ? args : ['80']
  }
  if (patch.ssl !== undefined) {
    if (!listens.length) {
      b.push({ name: 'listen', args: patch.ssl ? ['443', 'ssl'] : ['80'] })
    } else if (patch.ssl) {
      // 给 443 端口的 listen 加 ssl；没有 443 时只给第一条加（保持单监听配置的旧行为）
      const tls = listens.filter((l) => (l.args[0] ?? '').startsWith('443'))
      const targets = tls.length ? tls : [listens[0]]
      for (const l of targets) if (!l.args.includes('ssl')) l.args.push('ssl')
    } else {
      for (const l of listens) l.args = l.args.filter((a) => a !== 'ssl')
    }
  }
  if (patch.cert) setSingle(b, 'ssl_certificate', patch.cert)
  markDirty()
}

/** 按行更新第 idx 条 listen（保留其余 listen 不动） */
function applySrvListen(idx: number, value: string): void {
  const s = sel.value
  if (!s?.directive.block) return
  const listens = s.directive.block.filter((x) => x.name === 'listen' && !x.block)
  const target = listens[idx]
  if (!target) return
  const args = tokenizeNginxArgs(value)
  target.args = args.length ? args : ['80']
  markDirty()
}

/** upstream 节点回写 */
function applyUpsNode(node: UpsNode): void {
  const args = [node.addr]
  if (node.weight && node.weight !== '1') args.push(`weight=${node.weight}`)
  if (node.maxFails) args.push(`max_fails=${node.maxFails}`)
  if (node.failTimeout) args.push(`fail_timeout=${node.failTimeout}`)
  if (node.down) args.push('down')
  node.directive.args = args
  markDirty()
}

function setUpsStrategy(strategy: string): void {
  const s = sel.value
  if (!s?.directive.block) return
  const b = s.directive.block
  b.filter((d) => ['ip_hash', 'least_conn', 'least_time'].includes(d.name)).forEach((d) => {
    const i = b.indexOf(d)
    if (i >= 0) b.splice(i, 1)
  })
  if (strategy !== 'round') b.unshift({ name: strategy, args: [] })
  markDirty()
}

function addUpsNode(): void {
  const s = sel.value
  if (!s?.directive.block) return
  s.directive.block.push({ name: 'server', args: ['127.0.0.1:8080'] })
  markDirty()
}

/** 添加一条空自定义指令（输入后回写；序列化时空名指令自动忽略） */
function addCustom(): void {
  const b = sel.value?.directive.block
  if (!b) return
  b.push({ name: '', args: [] })
  markDirty()
}

/** 是否空白文件（内容为空且无节点，仅存在于界面，可移除） */
function isBlankFile(fileName: string): boolean {
  const f = files.value.find((x) => x.fileName === fileName)
  if (!f) return false
  return !f.content.trim() && !(editing[fileName]?.length)
}

/** 移除空白文件（从界面删除；从未写入服务器） */
function removeBlankFile(fileName: string): void {
  files.value = files.value.filter((x) => x.fileName !== fileName)
  delete editing[fileName]
  delete dirty.value[fileName]
  if (sel.value?.fileName === fileName) sel.value = null
  message.success(`已移除 ${fileName}`)
}

/** 在当前 server 下新增 location（默认全量代理模板） */
function addLocation(): void {
  const b = sel.value?.directive.block
  if (!b) return
  b.push({
    name: 'location',
    args: ['/'],
    block: [
      { name: 'proxy_pass', args: ['http://127.0.0.1:8080'] },
      { name: 'proxy_set_header', args: ['Host', '$host'] },
      { name: 'proxy_set_header', args: ['X-Real-IP', '$remote_addr'] }
    ]
  })
  markDirty()
  message.success('已新增 location /（默认代理模板，可改路径与转发目标）')
}

/** 删除一条自定义指令 */
function removeCustom(d: NginxDirectiveLite): void {
  const b = sel.value?.directive.block
  if (!b) return
  const i = b.indexOf(d)
  if (i >= 0) b.splice(i, 1)
  markDirty()
}

/** 自定义指令编辑（name + 参数串） */
function customText(d: NginxDirectiveLite): string {
  return [d.name, ...d.args].join(' ')
}
function applyCustom(d: NginxDirectiveLite, text: string): void {
  // 按 nginx 词法解析（保留引号参数里的空格，如 log_format 格式串）
  const parts = tokenizeNginxArgs(text.trim().replace(/;\s*$/, ''))
  // 名称清空就真的清空（序列化时忽略该行）；原来保留旧名会存成一条只剩参数的坏指令
  d.name = parts.shift() ?? ''
  d.args = parts
  markDirty()
}

// ============ 保存（diff 预览 → nginx -t + 备份 + 写回） ============
const saveDlg = ref({ show: false, fileName: '', diff: [] as Array<{ type: 'ctx' | 'add' | 'del'; text: string }>, saving: false })

/** 行级 diff（LCS 简化：逐行对比增删） */
function lineDiff(oldText: string, newText: string): Array<{ type: 'ctx' | 'add' | 'del'; text: string }> {
  const a = oldText.split('\n')
  const b = newText.split('\n')
  // 简单 LCS（文件行数几百内可接受）
  const n = a.length
  const m = b.length
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
  const out: Array<{ type: 'ctx' | 'add' | 'del'; text: string }> = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ type: 'ctx', text: a[i] })
      i++
      j++
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push({ type: 'del', text: a[i++] })
    } else {
      out.push({ type: 'add', text: b[j++] })
    }
  }
  while (i < n) out.push({ type: 'del', text: a[i++] })
  while (j < m) out.push({ type: 'add', text: b[j++] })
  return out
}

/** 序列化编辑态（与主进程 nginx-parser 共用 quoteNginxArg 转义规则，避免含空格/特殊字符参数生成非法配置） */
function serializeLite(directives: NginxDirectiveLite[], indent = 0): string {
  const pad = '    '.repeat(indent)
  const lines: string[] = []
  for (const d of directives) {
    if (d.commentsBefore) for (const c of d.commentsBefore) lines.push(pad + c)
    if (d.name === '#tail' || !d.name) continue // 空名指令（未填写的自定义行）忽略
    const head = [d.name, ...d.args.map(quoteNginxArg)].join(' ')
    if (d.block) {
      lines.push(pad + head + ' {')
      lines.push(serializeLite(d.block, indent + 1))
      lines.push(pad + '}')
    } else {
      lines.push(pad + head + ';')
    }
  }
  return lines.join('\n')
}

/** upstream 节点（表单模型里的行，回写靠 directive 引用） */
interface UpsNode {
  directive: NginxDirectiveLite
  addr: string
  weight: string
  maxFails: string
  failTimeout: string
  down: boolean
}

/** upstream 节点字段的草稿 key */
function upsKey(nd: UpsNode, field: 'addr' | 'weight' | 'maxFails' | 'failTimeout'): string {
  return `ups:${uid(nd.directive)}:${field}`
}
function upsDraft(nd: UpsNode, field: 'addr' | 'weight' | 'maxFails' | 'failTimeout'): string {
  return draft(upsKey(nd, field), nd[field])
}
function upsUpdate(nd: UpsNode, field: 'addr' | 'weight' | 'maxFails' | 'failTimeout', v: string): void {
  onDraft(upsKey(nd, field), v, () => onNodeField(nd, field, v))
}

/** 自定义指令的草稿（模板里少写一遍 key 表达式） */
function customDraftValue(d: NginxDirectiveLite): string {
  return draft(`custom:${uid(d)}`, customText(d))
}
function customDraftUpdate(d: NginxDirectiveLite, v: string): void {
  onDraft(`custom:${uid(d)}`, v, () => applyCustom(d, v))
}

/** 当前文件的编辑后文本 */
function currentText(fileName: string): string {
  if (editingText[fileName] !== undefined) return editingText[fileName]
  return serializeLite(editing[fileName] ?? [])
}
/** 基准文本（原 AST 序列化——保证"没改就没 diff"） */
function baseText(fileName: string): string {
  const f = files.value.find((x) => x.fileName === fileName)
  if (!f) return ''
  if (!f.ast) return f.content
  return serializeLite(f.ast)
}

/** location 类型切换（script 内收窄，规避模板回调 null 检查） */
function onKindChange(v: string): void {
  const f = locForm.value
  applyLocForm({ kind: v, proxyPass: v === 'proxy' ? f?.proxyPass || 'http://127.0.0.1:8080' : undefined, root: v === 'static' ? f?.root || '/var/www' : undefined })
}

/** 删除当前 location（先标未保存再清选中，否则 markDirty 拿不到文件名） */
function removeCurrentLoc(): void {
  const s = sel.value
  if (!s?.parent?.block || !s.directive) return
  const b = s.parent.block
  const i = b.indexOf(s.directive)
  if (i >= 0) b.splice(i, 1)
  dirty.value[s.fileName] = true
  sel.value = null
}

/** 删除当前 server（同上，先标未保存） */
function removeCurrentSrv(): void {
  const s = sel.value
  if (!s) return
  const ast = editing[s.fileName]
  const i = ast?.indexOf(s.directive) ?? -1
  if (i >= 0) ast.splice(i, 1)
  dirty.value[s.fileName] = true
  sel.value = null
}

/** 删除 upstream 节点 */
function removeUpsNode(d: NginxDirectiveLite): void {
  if (!sel.value?.directive.block) return
  const b = sel.value.directive.block
  const i = b.indexOf(d)
  if (i >= 0) b.splice(i, 1)
  markDirty()
}

/** upstream 节点字段编辑 */
function onNodeField(nd: UpsNode, k: 'addr' | 'weight' | 'maxFails' | 'failTimeout', v: string): void {
  nd[k] = v
  applyUpsNode(nd)
}

function onNodeDown(nd: UpsNode, e: Event): void {
  nd.down = (e.target as HTMLInputElement).checked
  applyUpsNode(nd)
}

function confirmRemoveLoc(): void {
  dialog.warning({ title: '删除 location', content: '确定删除该 location？保存后生效。', positiveText: '删除', negativeText: '取消', onPositiveClick: removeCurrentLoc })
}

function confirmRemoveSrv(): void {
  dialog.warning({ title: '删除 server', content: '确定删除整个 server 块？保存后生效。', positiveText: '删除', negativeText: '取消', onPositiveClick: removeCurrentSrv })
}

function openSave(fileName: string): void {
  const text = currentText(fileName).trim()
  if (!text) {
    message.warning('文件内容为空：删空了的文件不会写入服务器；如需彻底移除请到终端删除该文件')
    return
  }
  saveDlg.value.fileName = fileName
  saveDlg.value.diff = lineDiff(baseText(fileName), currentText(fileName))
  if (!saveDlg.value.diff.some((d) => d.type !== 'ctx')) {
    message.info('没有改动，无需保存')
    return
  }
  saveDlg.value.show = true
}

async function confirmSave(): Promise<void> {
  if (!ensureEnv()) return
  saveDlg.value.saving = true
  try {
    const fileName = saveDlg.value.fileName
    const f = files.value.find((x) => x.fileName === fileName)!
    const r = await window.api.nginxSave({
      serverId: props.serverId,
      mode: curMode.value,
      containerName: curContainer.value,
      confDir: confDir.value,
      fileName,
      content: currentText(fileName),
      originContent: f.content
    })
    if (r.ok) {
      // 更新基准
      f.content = currentText(fileName)
      f.ast = JSON.parse(JSON.stringify(editing[fileName] ?? null))
      dirty.value[fileName] = false
      message.success(`已写入并备份（${r.backupName}）；点「重载」生效`)
      saveDlg.value.show = false
    } else {
      message.error(`${r.error ?? '保存失败'}\n${r.output}`)
    }
  } catch (e) {
    // SFTP 读写失败/连接断开：不 catch 会静默停在弹窗上，用户不知道发生了什么
    message.error(`保存失败：${e instanceof Error ? e.message : String(e)}`)
  } finally {
    saveDlg.value.saving = false
  }
}

// ============ 校验 / 重载 ============
async function doTest(): Promise<void> {
  if (!ensureEnv()) return
  if (!ensureConn()) return
  try {
    const r = await window.api.nginxTest({ serverId: props.serverId, mode: curMode.value, containerName: curContainer.value })
    if (r.ok) message.success('nginx -t 通过 ✓')
    else message.error(`校验失败：\n${r.output}`)
  } catch (e) {
    message.error(`校验失败：${e instanceof Error ? e.message : String(e)}`)
  }
}

function doReload(): void {
  dialog.warning({
    title: '重载 nginx',
    content: '平滑重载不断连接。若重载后异常，可在备份与回滚中恢复配置。',
    positiveText: '确认重载',
    negativeText: '取消',
    onPositiveClick: async () => {
      if (!ensureEnv() || !ensureConn()) return
      try {
        const r = await window.api.nginxReload({ serverId: props.serverId, mode: curMode.value, containerName: curContainer.value })
        if (r.ok) message.success('重载完成')
        else message.error(`重载输出：\n${r.output}`)
      } catch (e) {
        message.error(`重载失败：${e instanceof Error ? e.message : String(e)}`)
      }
    }
  })
}

// ============ 备份与回滚 ============
const backupDlg = ref({ show: false, fileName: '', list: [] as NginxBackupItem[], loading: false })

async function openBackups(fileName: string): Promise<void> {
  if (!ensureEnv() || !ensureConn()) return
  const seq = ++backupSeq
  const serverId = props.serverId
  const dir = confDir.value
  backupDlg.value.fileName = fileName
  backupDlg.value.show = true
  backupDlg.value.loading = true
  try {
    const list = await window.api.nginxBackups({ serverId, confDir: dir, fileName })
    if (seq !== backupSeq || serverId !== props.serverId || backupDlg.value.fileName !== fileName) return
    backupDlg.value.list = list
  } catch (e) {
    if (seq !== backupSeq) return
    // 请求失败不能显示成"暂无备份"（会让人以为真没有可回滚的版本）
    backupDlg.value.list = []
    message.error(`读取备份列表失败：${e instanceof Error ? e.message : String(e)}`)
  } finally {
    if (seq === backupSeq) backupDlg.value.loading = false
  }
}

function doRollback(item: NginxBackupItem): void {
  dialog.warning({
    title: '回滚确认',
    content: `用备份 ${item.name} 覆盖当前 ${backupDlg.value.fileName}？当前内容会先自动备份。`,
    positiveText: '回滚',
    negativeText: '取消',
    onPositiveClick: async () => {
      try {
        const r = await window.api.nginxRollback({
          serverId: props.serverId,
          confDir: confDir.value,
          fileName: backupDlg.value.fileName,
          backupName: item.name
        })
        if (r.ok) {
          message.success('已回滚，重新加载配置')
          await load()
        } else message.error(r.error ?? '回滚失败')
      } catch (e) {
        message.error(`回滚失败：${e instanceof Error ? e.message : String(e)}`)
      }
    }
  })
}

// ============ 新建向导 ============
const wizard = ref({
  show: false,
  type: 'proxy' as 'proxy' | 'static' | 'https' | 'upstream',
  name: '',
  port: '80',
  backend: '127.0.0.1:8080',
  /** 存入方式：new=新建独立文件 append=追加到现有文件 */
  saveTo: 'new' as 'new' | 'append',
  /** 新文件名（不含 .conf 后缀） */
  newFileName: '',
  /** 追加目标文件 */
  targetFile: ''
})
/** 追加目标可选文件 */
const appendOptions = computed(() => files.value.filter((f) => f.ast).map((f) => ({ label: f.fileName, value: f.fileName })))
function suggestFileName(): string {
  return wizard.value.name ? wizard.value.name.split('.')[0].replace(/[^\w-]/g, '') || 'new-site' : 'new-site'
}
function openWizard(): void {
  wizard.value.name = ''
  wizard.value.newFileName = ''
  wizard.value.saveTo = 'new'
  wizard.value.port = '80'
  wizard.value.backend = '127.0.0.1:8080'
  wizard.value.targetFile = ''
  wizard.value.show = true
}
/** 生成配置片段并插入 */
async function applyWizard(): Promise<void> {
  if (!wizard.value.name.trim()) {
    message.warning('请填写域名/名称')
    return
  }
  const mkLocProxy = (): NginxDirectiveLite => ({
    name: 'location',
    args: ['/'],
    block: [
      { name: 'proxy_pass', args: [wizard.value.type === 'upstream' ? `http://${wizard.value.name}` : `http://${wizard.value.backend}`] },
      { name: 'proxy_set_header', args: ['Host', '$host'] },
      { name: 'proxy_set_header', args: ['X-Real-IP', '$remote_addr'] },
      { name: 'proxy_set_header', args: ['X-Forwarded-For', '$proxy_add_x_forwarded_for'] }
    ]
  })
  let node: NginxDirectiveLite
  if (wizard.value.type === 'upstream') {
    node = { name: 'upstream', args: [wizard.value.name.trim()], block: [{ name: 'server', args: [wizard.value.backend] }] }
  } else {
    const listenArgs = wizard.value.type === 'https' ? [wizard.value.port || '443', 'ssl'] : [wizard.value.port || '80']
    node = {
      name: 'server',
      args: [],
      block: [
        { name: 'listen', args: listenArgs },
        { name: 'server_name', args: [wizard.value.name.trim()] },
        ...(wizard.value.type === 'https'
          ? [{ name: 'ssl_certificate', args: [`/etc/nginx/certs/${wizard.value.name.trim()}.pem`] }, { name: 'ssl_certificate_key', args: [`/etc/nginx/certs/${wizard.value.name.trim()}.key`] }]
          : []),
        ...(wizard.value.type === 'static'
          ? [{ name: 'root', args: ['/var/www/' + suggestFileName()] }, { name: 'index', args: ['index.html'] }]
          : [mkLocProxy()])
      ]
    }
  }
  if (wizard.value.saveTo === 'new') {
    const base = (wizard.value.newFileName.trim() || suggestFileName()).replace(/.conf$/, '')
    const fileName = `${base}.conf`
    if (files.value.some((f) => f.fileName === fileName)) {
      message.warning(`文件 ${fileName} 已存在，请换个名字或改为追加`)
      return
    }
    // 新建文件：基准 AST 必须留空（与编辑态分开），否则基准和编辑态恒等，永远提示"没有改动"存不进去
    const newFile: NginxConfFile = { fileName, content: '', ast: [] }
    files.value.push(newFile)
    editing[fileName] = [node]
    dirty.value[fileName] = true
  } else {
    if (!wizard.value.targetFile) {
      message.warning('请选择要追加的文件')
      return
    }
    editing[wizard.value.targetFile]?.push(JSON.parse(JSON.stringify(node)))
    dirty.value[wizard.value.targetFile] = true
  }
  wizard.value.show = false
  message.success('已生成（进入编辑，检查无误后保存才会写入服务器）')
}

</script>

<template>
  <n-modal
    :show="show"
    @update:show="(v: boolean) => (v ? emit('update:show', true) : requestClose())"
    preset="card"
    title="🌐 NGINX 可视化配置"
    style="width: 1080px"
    class="ngx-modal"
  >
    <div class="ngx">
    <!-- 顶栏第一行：实例选择（自动检测） + 操作区 -->
    <div class="top">
      <div class="top-group">
        <!-- 检测到多个实例时下拉切换；单个实例只显示名称 -->
        <n-select
          v-if="instances.length"
          :value="currentKey"
          :options="instanceOptions"
          size="small"
          style="width: 300px"
          @update:value="onInstanceChange"
        />
        <n-input
          v-model:value="manualContainer"
          size="small"
          placeholder="可选：手动指定容器名"
          style="width: 170px"
          @keydown.enter="detect"
        />
      </div>
      <div class="gap" />
      <div class="top-actions">
        <n-button size="small" type="primary" :loading="loading" @click="detect">检测 / 刷新</n-button>
        <n-button size="small" @click="doTest">检测语法</n-button>
        <n-button size="small" @click="activeFile && openBackups(activeFile)">备份与回滚</n-button>
        <n-button size="small" type="warning" @click="doReload">重载 nginx</n-button>
      </div>
    </div>

    <!-- 顶栏第二行：环境状态（检测后出现；纯状态展示，如需改目录走弹窗） -->
    <div v-if="current" class="env-bar">
      <span class="env-ok">●</span>
      <span class="env-item">
        {{ current.mode === 'host' ? '宿主机' : `容器 ${current.containerName}` }} · nginx/<b>{{ current.version }}</b>
      </span>
      <span class="env-sep">|</span>
      <span class="env-item" title="配置目录">{{ dirOk ? confDir : '目录未指定' }}</span>
      <span class="env-sep">|</span>
      <span class="env-item">{{ files.length }} 个文件</span>
      <!-- 容器配置目录未挂载：明确说明，不能让人以为只是没探测到 -->
      <span v-if="current.note" class="env-note">⚠ {{ current.note }}</span>
      <div class="gap" />
      <n-button v-if="!dirOk" size="tiny" type="warning" @click="openDirDlg">指定目录</n-button>
    </div>

    <!-- 未加载：引导页（不发请求，等用户点检测） -->
    <div v-if="!files.length" class="first-guide">
      <div class="guide-icon">🌐</div>
      <div class="guide-title">点上方「检测 / 刷新」自动查找 nginx</div>
      <div class="guide-sub">
        宿主机直装和运行中的容器都会检测出来（多个实例可在顶部切换）；容器需把配置目录挂载到宿主机才可编辑
      </div>
    </div>
    <template v-else>
    <div class="body">
      <!-- 左侧树 -->
      <div class="tree">
        <div class="tree-title">配置结构（{{ files.length }} 个文件）</div>
        <div v-if="!files.length" class="tree-empty">{{ loading ? '加载中…' : '无配置文件（检查目录）' }}</div>
        <div v-for="f in tree" :key="f.fileName" class="file" :class="{ collapsed: collapsedFiles[f.fileName] }">
          <div v-if="!f.textMode && !f.servers.length && !f.upstreams.length" class="node" style="color: var(--text-faint)">（空文件：可由「＋新增」添加内容，或忽略不保存）</div>
          <div class="file-head" @click="toggleFile(f.fileName)">
            <span class="arrow" :class="{ closed: collapsedFiles[f.fileName] }">▾</span>
            <span class="file-name">📁 {{ f.fileName }}</span>
            <span v-if="dirty[f.fileName]" class="dirty" title="有未保存修改">●</span>
            <span class="count">{{ f.servers.length + f.upstreams.length }}</span>
            <span
              v-if="isBlankFile(f.fileName)"
              class="file-del"
              title="删除此空白文件（仅界面移除，不影响服务器）"
              @click.stop="removeBlankFile(f.fileName)"
            >✕</span>
          </div>
          <div v-show="!collapsedFiles[f.fileName]">
            <template v-if="!f.textMode">
              <div
                v-for="u in f.upstreams"
                :key="'u' + uid(u)"
                class="node"
                :class="{ sel: sel?.fileName === f.fileName && sel?.directive === u }"
                @click="selectNode(f.fileName, 'upstream', u)"
              >
                <span class="node-txt">🔀 upstream {{ u.args[0] }}</span>
              </div>
              <template v-for="sv in f.servers" :key="'s' + uid(sv)">
                <div
                  class="node server-node"
                  :class="{ sel: sel?.fileName === f.fileName && sel?.directive === sv }"
                  @click="selectNode(f.fileName, 'server', sv); toggleServer(srvKey(f.fileName, sv))"
                >
                  <span class="arrow small" :class="{ closed: collapsedServers[srvKey(f.fileName, sv)] }">▾</span>
                  <span class="node-txt">🌐 {{ sv.block?.find((d) => d.name === 'server_name')?.args?.[0] || sv.block?.find((d) => d.name === 'listen')?.args?.[0] || 'server' }}</span>
                  <span class="tag">{{ sv.block?.find((d) => d.name === 'listen')?.args?.[0] }}</span>
                </div>
                <div v-show="!collapsedServers[srvKey(f.fileName, sv)]">
                  <div
                    v-for="l in sv.block?.filter((d) => d.name === 'location')"
                    :key="'l' + uid(l)"
                    class="node sub"
                    :class="{ sel: sel?.fileName === f.fileName && sel?.directive === l }"
                    @click="selectNode(f.fileName, 'location', l, sv)"
                  >
                    <span class="node-txt">📍 {{ l.args.join(' ') }}</span>
                  </div>
                </div>
              </template>
            </template>
            <div
              v-else
              class="node"
              :class="{ sel: textFile === f.fileName }"
              @click="selectTextFile(f.fileName)"
            >📝 文本模式（结构复杂）</div>
          </div>
        </div>
        <n-button size="small" dashed block style="margin-top: 10px" @click="openWizard">＋ 新增 server / upstream</n-button>
      </div>


      <!-- 右侧编辑区 -->
      <div class="editor">
        <!-- 文本降级模式 -->
        <template v-if="activeConf && !activeConf.ast">
          <div class="ed-head">
            <span class="ed-title">📝 {{ activeFile }}（文本模式）</span>
            <span class="ed-path">结构复杂，保真原文编辑</span>
          </div>
          <textarea v-model="editingText[activeFile]" class="textedit" @input="dirty[activeFile] = true" />
          <div class="ed-actions">
            <n-button size="small" type="primary" @click="openSave(activeFile)">保存（预览改动）</n-button>
          </div>
        </template>

        <!-- location 表单 -->
        <template v-else-if="sel?.kind === 'location' && locForm">
          <div class="ed-head">
            <span class="ed-title">📍 location {{ locForm.path }}</span>
            <span class="ed-path">{{ sel.fileName }}</span>
            <span v-if="dirty[sel.fileName]" class="dirty-tag">● 有未保存修改</span>
          </div>
          <div class="card">
            <h4>基础</h4>
            <div class="note" style="margin: 0 0 10px">路径 = nginx 的 location 匹配规则：<code>/</code> 表示该域名下的<b>全部请求</b>；<code>/api/</code> 只匹配此前缀的请求。一个 server 下可以有多个路径，各走各的转发。</div>
            <div class="frow"><span class="fl">路径</span><n-input :value="draft('loc.path', locForm.path)" size="small" style="width: 200px" @update:value="(v: string) => onDraft('loc.path', v, () => applyLocForm({ path: v }))" /></div>
            <div class="frow"><span class="fl">类型</span>
              <n-radio-group
                :value="locForm.kind"
                size="small"
                @update:value="(v: string) => onKindChange(v)"
              >
                <n-radio-button value="proxy">反向代理</n-radio-button>
                <n-radio-button value="static">静态站点</n-radio-button>
                <n-radio-button value="other">其他</n-radio-button>
              </n-radio-group>
            </div>
          </div>
          <div v-if="locForm.kind === 'proxy'" class="card">
            <h4>转发</h4>
            <div class="frow"><span class="fl">转发到</span><n-input :value="draft('loc.pass', locForm.proxyPass)" size="small" style="width: 260px" placeholder="upstream 名或 http://ip:port" @update:value="(v: string) => onDraft('loc.pass', v, () => applyLocForm({ kind: 'proxy', proxyPass: v }))" /></div>
            <div class="frow"><span class="fl">读超时(秒)</span><n-input :value="draft('loc.timeout', locForm.timeout)" size="small" style="width: 90px" @update:value="(v: string) => onDraft('loc.timeout', v, () => applyLocForm({ timeout: v }))" /></div>
            <div class="frow"><span class="fl">常用开关</span>
              <span class="sw-item">传递真实IP（X-Real-IP）
                <n-switch :value="locForm.realIp" size="small" @update:value="(v: boolean) => applyLocForm({ realIp: v })" />
              </span>
              <span class="sw-item">WebSocket 支持
                <n-switch :value="locForm.websocket" size="small" @update:value="(v: boolean) => applyLocForm({ websocket: v })" />
              </span>
            </div>
          </div>
          <div v-if="locForm?.kind === 'static'" class="card">
            <h4>静态</h4>
            <div class="frow"><span class="fl">根目录</span><n-input :value="draft('loc.root', locForm?.root ?? '')" size="small" style="width: 260px" @update:value="(v: string) => onDraft('loc.root', v, () => applyLocForm({ kind: 'static', root: v }))" /></div>
          </div>
          <div class="card">
            <h4>自定义指令（原文保留，保存时原样写回）</h4>
            <div v-for="(d, i) in locForm?.customs ?? []" :key="'c' + uid(d)" class="raw-item">
              <n-input :value="customDraftValue(d)" size="small" placeholder="指令名 参数…" @update:value="(v: string) => customDraftUpdate(d, v)" />
              <span class="raw-del" title="删除此指令" @click="removeCustom(d)">✕</span>
            </div>
            <n-button size="tiny" dashed @click="addCustom">＋ 添加指令</n-button>
            <div class="note">表单之外的指令在这里编辑；留空名称的行保存时忽略。</div>
          </div>
          <div class="ed-actions">
            <n-button size="small" quaternary type="error" @click="confirmRemoveLoc">删除此 location</n-button>
            <div class="gap" />
            <n-button size="small" type="primary" @click="openSave(sel.fileName)">保存（预览改动）</n-button>
          </div>
        </template>

        <!-- server 表单 -->
        <template v-else-if="sel?.kind === 'server' && srvForm">
          <div class="ed-head">
            <span class="ed-title">🌐 server {{ srvForm.serverName }}</span>
            <span class="ed-path">{{ sel.fileName }} · listen {{ srvForm.listen }}</span>
            <span v-if="dirty[sel.fileName]" class="dirty-tag">● 有未保存修改</span>
          </div>
          <div class="card">
            <h4>基础</h4>
            <div class="frow"><span class="fl">域名</span><n-input :value="draft('srv.name', srvForm.serverName)" size="small" style="width: 260px" @update:value="(v: string) => onDraft('srv.name', v, () => applySrvForm({ serverName: v }))" /></div>
            <div class="frow" v-for="(l, idx) in srvForm.listens" :key="'listen' + idx">
              <span class="fl">{{ idx === 0 ? '监听' : '' }}</span>
              <n-input
                :value="draft('srv.listen.' + idx, l)"
                size="small"
                style="width: 180px"
                placeholder="如 80 或 443 ssl http2"
                @update:value="(v: string) => onDraft('srv.listen.' + idx, v, () => applySrvListen(idx, v))"
              />
            </div>
            <div class="frow"><span class="fl">HTTPS</span>
              <n-switch :value="srvForm.ssl" size="small" @update:value="(v: boolean) => applySrvForm({ ssl: v })">ssl</n-switch>
              <n-input v-if="srvForm.ssl" :value="draft('srv.cert', srvForm.cert)" size="small" style="width: 260px" placeholder="证书路径" @update:value="(v: string) => onDraft('srv.cert', v, () => applySrvForm({ cert: v }))" />
            </div>
          </div>
          <div class="card">
            <h4>自定义指令（原文保留）</h4>
            <div v-for="(d, i) in srvForm?.customs ?? []" :key="'c' + uid(d)" class="raw-item">
              <n-input :value="customDraftValue(d)" size="small" placeholder="指令名 参数…" @update:value="(v: string) => customDraftUpdate(d, v)" />
              <span class="raw-del" title="删除此指令" @click="removeCustom(d)">✕</span>
            </div>
            <n-button size="tiny" dashed @click="addCustom">＋ 添加指令</n-button>
          </div>
          <div class="ed-actions">
            <n-button size="small" dashed @click="addLocation">＋ 在此 server 下新增 location</n-button>
            <div class="gap" />
            <n-button size="small" quaternary type="error" @click="confirmRemoveSrv">删除此 server</n-button>
            <n-button size="small" type="primary" @click="openSave(sel.fileName)">保存（预览改动）</n-button>
          </div>
        </template>

        <!-- upstream 表单 -->
        <template v-else-if="sel?.kind === 'upstream' && upsForm">
          <div class="ed-head">
            <span class="ed-title">🔀 upstream {{ upsForm.name }}</span>
            <span class="ed-path">{{ sel.fileName }}</span>
            <span v-if="dirty[sel.fileName]" class="dirty-tag">● 有未保存修改</span>
          </div>
          <div class="card">
            <h4>负载策略</h4>
            <n-radio-group :value="upsForm.strategy" size="small" @update:value="setUpsStrategy">
              <n-radio-button value="round">轮询(默认)</n-radio-button>
              <n-radio-button value="ip_hash">ip_hash</n-radio-button>
              <n-radio-button value="least_conn">least_conn</n-radio-button>
            </n-radio-group>
          </div>
          <div class="card">
            <h4>后端节点</h4>
            <table class="nodes">
              <tr><th>地址</th><th style="width: 70px">权重</th><th style="width: 80px">max_fails</th><th style="width: 90px">fail_timeout</th><th style="width: 50px">下线</th><th style="width: 36px"></th></tr>
              <tr v-for="nd in upsForm.nodes" :key="uid(nd.directive)">
                <td><n-input :value="upsDraft(nd, 'addr')" size="tiny" @update:value="(v: string) => upsUpdate(nd, 'addr', v)" /></td>
                <td><n-input :value="upsDraft(nd, 'weight')" size="tiny" @update:value="(v: string) => upsUpdate(nd, 'weight', v)" /></td>
                <td><n-input :value="upsDraft(nd, 'maxFails')" size="tiny" @update:value="(v: string) => upsUpdate(nd, 'maxFails', v)" /></td>
                <td><n-input :value="upsDraft(nd, 'failTimeout')" size="tiny" @update:value="(v: string) => upsUpdate(nd, 'failTimeout', v)" /></td>
                <td style="text-align: center"><input type="checkbox" :checked="nd.down" @change="(e: Event) => onNodeDown(nd, e)" /></td>
                <td><span class="del" @click="removeUpsNode(nd.directive)">✕</span></td>
              </tr>
            </table>
            <n-button size="small" dashed style="margin-top: 8px" @click="addUpsNode">＋ 添加节点</n-button>
            <div class="note">勾选「下线」= 加 down 标记（不删配置，随时恢复）</div>
          </div>
          <div class="ed-actions">
            <div class="gap" />
            <n-button size="small" type="primary" @click="openSave(sel.fileName)">保存（预览改动）</n-button>
          </div>
        </template>

        <!-- 未选中 -->
        <div v-else class="empty">
          <div class="empty-icon">🌐</div>
          <div>选择左侧的 server / location / upstream 开始编辑</div>
        </div>
      </div>
    </div>
    </template>
    </div>

    <!-- 保存 diff 弹窗 -->
    <n-modal :show="saveDlg.show" preset="card" title="保存改动" style="width: 680px" @update:show="(v: boolean) => (saveDlg.show = v)">
      <div class="hint-bar">
        确认写入 <b>{{ saveDlg.fileName }}</b>。写入前自动备份；写入后立即执行 <b>nginx -t</b>，失败自动回滚。
      </div>
      <div class="diff">
        <div v-for="(l, i) in saveDlg.diff" :key="i" :class="l.type">{{ l.type === 'ctx' ? '  ' : l.type === 'del' ? '- ' : '+ ' }}{{ l.text }}</div>
      </div>
      <template #footer>
        <div style="display: flex; justify-content: flex-end; gap: 8px">
          <n-button size="small" @click="saveDlg.show = false">取消</n-button>
          <n-button size="small" type="primary" :loading="saveDlg.saving" @click="confirmSave">确认写入</n-button>
        </div>
      </template>
    </n-modal>

    <!-- 新建向导 -->
    <n-modal :show="wizard.show" preset="card" title="新增配置" style="width: 540px" @update:show="(v: boolean) => (wizard.show = v)">
      <div class="card" style="margin-bottom: 10px">
        <h4>类型</h4>
        <n-radio-group v-model:value="wizard.type" size="small">
          <n-radio-button value="proxy">反向代理站</n-radio-button>
          <n-radio-button value="static">静态站点</n-radio-button>
          <n-radio-button value="https">HTTPS 站点</n-radio-button>
          <n-radio-button value="upstream">upstream</n-radio-button>
        </n-radio-group>
      </div>
      <div class="card">
        <h4>参数</h4>
        <div class="frow"><span class="fl">名称</span><n-input v-model:value="wizard.name" size="small" :placeholder="wizard.type === 'upstream' ? 'upstream 名（如 backend_api）' : '域名（如 api.example.com）'" style="width: 280px" /></div>
        <div v-if="wizard.type !== 'upstream'" class="frow"><span class="fl">监听端口</span><n-input v-model:value="wizard.port" size="small" style="width: 110px" /></div>
        <div class="frow"><span class="fl">后端地址</span><n-input v-model:value="wizard.backend" size="small" style="width: 200px" placeholder="ip:port" /></div>
        <div class="frow">
          <span class="fl">存入方式</span>
          <n-radio-group v-model:value="wizard.saveTo" size="small">
            <n-radio-button value="new">新建独立文件</n-radio-button>
            <n-radio-button value="append">追加到现有文件</n-radio-button>
          </n-radio-group>
        </div>
        <div class="frow">
          <span class="fl">{{ wizard.saveTo === 'new' ? '文件名' : '目标文件' }}</span>
          <n-input v-if="wizard.saveTo === 'new'" v-model:value="wizard.newFileName" size="small" style="width: 240px" :placeholder="suggestFileName()">
            <template #suffix>.conf</template>
          </n-input>
          <n-select v-else v-model:value="wizard.targetFile" :options="appendOptions" size="small" style="width: 240px" placeholder="选择要追加的文件" />
        </div>
      </div>
      <div class="note">推荐一个站点一个独立 conf 文件，便于管理与回滚；生成后进入编辑态，保存才会写入服务器（仍走校验 + 备份链）。</div>
      <template #footer>
        <div style="display: flex; justify-content: flex-end; gap: 8px">
          <n-button size="small" @click="wizard.show = false">取消</n-button>
          <n-button size="small" type="primary" @click="applyWizard">生成配置</n-button>
        </div>
      </template>
    </n-modal>

    <!-- 备份与回滚 -->
    <n-modal :show="backupDlg.show" preset="card" :title="`备份与回滚 · ${backupDlg.fileName}`" style="width: 620px" @update:show="(v: boolean) => (backupDlg.show = v)">
      <table class="nodes">
        <tr><th>备份时间</th><th style="width: 90px">大小</th><th></th></tr>
        <tr v-if="!backupDlg.list.length && !backupDlg.loading"><td colspan="3" class="note" style="text-align:center; padding: 16px 0">暂无备份</td></tr>
        <tr v-for="b in backupDlg.list" :key="b.name">
          <td>{{ b.time }}</td>
          <td>{{ (b.size / 1024).toFixed(1) }} KB</td>
          <td><n-button size="tiny" @click="doRollback(b)">回滚到此版本</n-button></td>
        </tr>
      </table>
      <div class="note">备份保存在服务器上配置文件同目录（{{ confDir }}/<code>{{ backupDlg.fileName }}</code>.bak.时间戳），保留最近 10 份；回滚前当前文件也会自动备份，双向可退。</div>
    </n-modal>

    <!-- 目录手动指定（兜底） -->
    <n-modal :show="dirDlg.show" preset="card" title="指定配置目录" style="width: 480px">
      <div class="note" style="margin-bottom: 10px">自动探测未找到 conf.d 目录，请输入服务器上的配置目录路径（如 /etc/nginx/conf.d）。</div>
      <n-input v-model:value="dirDlg.dir" size="small" placeholder="/etc/nginx/conf.d" @keydown.enter="confirmDir" />
      <template #footer>
        <div style="display: flex; justify-content: flex-end; gap: 8px">
          <n-button size="small" @click="dirDlg.show = false">取消</n-button>
          <n-button size="small" type="primary" @click="confirmDir">确定并加载</n-button>
        </div>
      </template>
    </n-modal>
  </n-modal>
</template>

<style scoped>
.ngx { display: flex; flex-direction: column; height: 68vh; background: var(--bg); border-radius: 0 0 8px 8px; overflow: hidden; }
.first-guide { height: 68vh; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 10px; }
.guide-icon { font-size: 44px; }
.guide-title { font-size: 14px; color: var(--text); }
.guide-sub { font-size: 12px; color: var(--text-faint); }
.top {
  display: flex; align-items: center; gap: 10px; padding: 10px 14px;
  background: var(--bg-panel); border-bottom: 1px solid var(--border);
}
.top-group { display: inline-flex; align-items: center; gap: 8px; }
.top-actions { display: inline-flex; align-items: center; gap: 4px; }
.env-bar {
  display: flex; align-items: center; gap: 10px; padding: 6px 14px;
  background: rgba(24, 160, 88, 0.07); border-bottom: 1px solid var(--border);
  font-size: 12px; color: var(--text-dim);
}
.env-ok { color: var(--primary); font-size: 10px; }
.env-item b { color: var(--primary-bright); font-weight: 600; }
.env-sep { color: var(--border); }
/* 实例不可用原因（如容器配置目录未挂载） */
.env-note { font-size: 11px; color: var(--warn); }
.lbl { font-size: 12px; color: var(--text-dim); }
.stat { font-size: 12px; color: var(--text-dim); }
.stat b { color: var(--primary-bright); }
.stat[title] { cursor: pointer; }
.stat[title]:hover { text-decoration: underline; }
.gap { flex: 1; }
.body { flex: 1; display: flex; min-height: 0; }
.tree { width: 260px; flex-shrink: 0; background: var(--bg-panel); border-right: 1px solid var(--border); padding: 10px; overflow-y: auto; }
.tree-empty { color: var(--text-faint); font-size: 12px; text-align: center; padding: 24px 0; }
.node.sub { padding-left: 40px; }
.editor { flex: 1; overflow-y: auto; padding: 14px; }
.ed-head { display: flex; align-items: center; gap: 10px; margin-bottom: 12px; }
.ed-title { font-size: 14px; font-weight: 600; }
.ed-path { font-size: 11px; color: var(--text-faint); font-family: Consolas, monospace; }
.dirty-tag { font-size: 11px; color: var(--warn); }
.card { background: var(--bg-hover); border: 1px solid var(--border); border-radius: 8px; padding: 12px 14px; margin-bottom: 10px; }
.card h4 { font-size: 12px; color: var(--text-dim); font-weight: 600; margin-bottom: 10px; }
.frow { display: flex; align-items: center; gap: 10px; margin-bottom: 8px; flex-wrap: wrap; }
.frow:last-child { margin-bottom: 0; }
.fl { width: 76px; font-size: 12px; color: var(--text-dim); text-align: right; flex-shrink: 0; }
.note { color: var(--text-faint); font-size: 11px; margin-top: 6px; }
.save-way { display: flex; flex-direction: column; gap: 8px; flex: 1; }
.save-way-item { border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; cursor: pointer; background: var(--bg-hover); }
.save-way-item.on { border-color: rgba(24, 160, 88, 0.5); background: rgba(24, 160, 88, 0.08); }
.way-title { font-size: 12.5px; color: var(--text-dim); }
.save-way-item.on .way-title { color: var(--primary-bright); }
.file-chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
.chip {
  display: inline-flex; align-items: center; gap: 4px;
  padding: 4px 12px; border-radius: 14px; font-size: 12px;
  border: 1px solid var(--border); background: var(--bg); color: var(--text-dim);
  cursor: pointer; user-select: none; transition: all 0.12s;
}
.chip:hover { border-color: var(--primary); color: var(--text); }
.chip.on { background: rgba(24, 160, 88, 0.16); border-color: var(--primary); color: var(--primary-bright); }
.chip-empty { font-size: 12px; color: var(--text-faint); padding: 4px 0; }
.sw-item { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: var(--text-dim); }
.raw-item { display: flex; align-items: center; gap: 6px; margin-bottom: 6px; font-family: Consolas, monospace; }
.raw-del { color: var(--text-faint); cursor: pointer; padding: 2px 6px; border-radius: 4px; flex-shrink: 0; }
.raw-del:hover { color: var(--danger); background: rgba(208, 48, 80, 0.12); }
.ed-actions { display: flex; gap: 8px; align-items: center; }
.empty { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px; color: var(--text-faint); }
.empty-icon { font-size: 38px; }
.textedit { flex: 1; width: 100%; background: var(--bg-panel); border: 1px solid var(--border); border-radius: 8px; color: var(--text); font-family: Consolas, monospace; font-size: 12.5px; padding: 12px; resize: none; outline: none; }
/* 树折叠与层次 */
.tree-title { font-size: 11px; color: var(--text-faint); padding: 2px 6px 8px; letter-spacing: 0.5px; }
.file { margin-bottom: 4px; }
.file-head {
  display: flex; align-items: center; gap: 6px; padding: 6px 8px; border-radius: 6px;
  cursor: pointer; font-weight: 600; color: var(--text); background: var(--bg-hover);
  border: 1px solid transparent; user-select: none;
}
.file-head:hover { border-color: var(--border); }
.file.collapsed .file-head { background: transparent; }
.file-name { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dirty { color: var(--warn); flex-shrink: 0; }
.file-del {
  color: var(--text-faint); cursor: pointer; padding: 0 4px; border-radius: 4px; font-size: 11px; flex-shrink: 0;
}
.file-del:hover { color: var(--danger); background: rgba(208, 48, 80, 0.12); }
.count {
  font-size: 10.5px; color: var(--text-faint); background: var(--bg-active);
  padding: 0 7px; border-radius: 8px; flex-shrink: 0; line-height: 17px;
}
.arrow {
  font-size: 10px; color: var(--text-faint); transition: transform 0.15s; flex-shrink: 0;
}
.arrow.closed { transform: rotate(-90deg); }
.arrow.small { font-size: 9px; }
.server-node { font-weight: 600; color: var(--text); }
.node { display: flex; align-items: center; gap: 6px; padding: 5px 8px 5px 20px; border-radius: 6px; cursor: pointer; color: var(--text-dim); font-size: 12.5px; }
.node .node-txt { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.node:hover { background: var(--bg-hover); }
.node.sel { background: rgba(24, 160, 88, 0.14); color: var(--primary-bright); }
.nodes { width: 100%; border-collapse: collapse; font-size: 12.5px; }
.nodes th { text-align: left; color: var(--text-faint); font-weight: 500; padding: 6px 6px; border-bottom: 1px solid var(--border); }
.nodes td { padding: 5px 6px; border-bottom: 1px solid var(--bg-hover); }
.del { color: var(--danger); cursor: pointer; }
.hint-bar { font-size: 12px; color: var(--text-dim); background: var(--bg-hover); border: 1px solid var(--border); border-radius: 6px; padding: 8px 12px; margin-bottom: 10px; }
.hint-bar b { color: var(--primary-bright); }
.diff { font-family: Consolas, monospace; font-size: 12px; border: 1px solid var(--border); border-radius: 6px; overflow: hidden; max-height: 380px; overflow-y: auto; }
.diff div { padding: 2px 10px; white-space: pre; }
.diff .ctx { background: var(--bg-hover); color: var(--text-dim); }
.diff .del { background: rgba(208, 48, 80, 0.12); color: #ff9db1; }
.diff .add { background: rgba(24, 160, 88, 0.12); color: #7ce2ae; }
</style>
