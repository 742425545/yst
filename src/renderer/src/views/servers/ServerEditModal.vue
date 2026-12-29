<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import {
  NButton,
  NForm,
  NFormItem,
  NInput,
  NInputNumber,
  NModal,
  NRadioGroup,
  NRadioButton,
  NSelect,
  NSpace,
  useMessage
} from 'naive-ui'
import type { AuthMethod, ServerConfig } from '@shared/types'
import { useAppStore } from '../../stores/app'

const props = defineProps<{
  show: boolean
  /** 编辑目标（null = 新建） */
  serverId: string | null
  /** 新建时预选的分组 */
  groupId: string
}>()

const emit = defineEmits<{ (e: 'update:show', v: boolean): void; (e: 'closed'): void }>()

const appStore = useAppStore()
const message = useMessage()

/** 表单模型（含明文密码/口令，保存时经加密落盘） */
const form = reactive({
  name: '',
  host: '',
  port: 22,
  username: 'root',
  authMethod: 'password' as AuthMethod,
  password: '',
  privateKeyPath: '',
  passphrase: '',
  jumpServerId: '',
  groupId: '',
  remark: ''
})

const testing = ref(false)
const testResult = ref<{ ok: boolean; error?: string } | null>(null)

/** 打开弹窗时初始化表单 */
watch(
  () => props.show,
  (v) => {
    if (!v) return
    testResult.value = null
    const editing = props.serverId ? appStore.servers.find((s) => s.id === props.serverId) : null
    if (editing) {
      Object.assign(form, {
        name: editing.name,
        host: editing.host,
        port: editing.port,
        username: editing.username,
        authMethod: editing.authMethod,
        password: '',
        privateKeyPath: editing.privateKeyPath ?? '',
        passphrase: '',
        jumpServerId: editing.jumpServerId ?? '',
        groupId: editing.groupId,
        remark: editing.remark ?? ''
      })
    } else {
      Object.assign(form, {
        name: '',
        host: '',
        port: 22,
        username: 'root',
        authMethod: 'password',
        password: '',
        privateKeyPath: '',
        passphrase: '',
        jumpServerId: '',
        groupId: props.groupId,
        remark: ''
      })
    }
  }
)

const groupOptions = computed(() => [
  { label: '未分组', value: '' },
  ...appStore.groups.map((g) => ({ label: g.name, value: g.id }))
])

/** 跳板机候选：其他已存服务器（排除自己防自引用） */
const jumpOptions = computed(() =>
  appStore.servers
    .filter((s) => s.id !== props.serverId)
    .map((s) => ({ label: `${s.name}（${s.host}）`, value: s.id }))
)

/** 校验必填 */
function validate(): boolean {
  if (!form.name.trim()) {
    message.error('请填写名称')
    return false
  }
  if (!form.host.trim()) {
    message.error('请填写主机地址')
    return false
  }
  if (!form.username.trim()) {
    message.error('请填写用户名')
    return false
  }
  if (form.authMethod === 'privateKey' && !form.privateKeyPath) {
    message.error('请选择私钥文件')
    return false
  }
  return true
}

/** 测试连接（不保存） */
async function testConnection(): Promise<void> {
  if (!form.host || !form.username) {
    message.error('请先填写主机和用户名')
    return
  }
  testing.value = true
  testResult.value = null
  try {
    testResult.value = await window.api.testConnection({
      host: form.host,
      port: form.port,
      username: form.username,
      authMethod: form.authMethod,
      plainPassword: form.password || undefined,
      privateKeyPath: form.privateKeyPath || undefined,
      plainPassphrase: form.passphrase || undefined,
      jumpServerId: form.jumpServerId || undefined,
      // 编辑时密码留空表示不改：测试用已存凭据
      serverId: props.serverId ?? undefined
    })
  } finally {
    testing.value = false
  }
}

/** 选私钥文件 */
async function pickKeyFile(): Promise<void> {
  try {
    const paths = await window.api.openFilePicker({ title: '选择私钥文件' })
    if (paths.length) form.privateKeyPath = paths[0]
  } catch (e) {
    message.error(`选择文件失败：${String(e)}`)
  }
}

/** 保存 */
async function save(): Promise<void> {
  if (!validate()) return
  const editing = props.serverId ? appStore.servers.find((s) => s.id === props.serverId) : null
  const server: ServerConfig = {
    id: editing?.id ?? `s-${Date.now()}`,
    name: form.name.trim(),
    host: form.host.trim(),
    port: form.port,
    username: form.username.trim(),
    authMethod: form.authMethod,
    privateKeyPath: form.authMethod === 'privateKey' ? form.privateKeyPath : undefined,
    jumpServerId: form.jumpServerId || undefined,
    groupId: form.groupId,
    remark: form.remark,
    createdAt: editing?.createdAt ?? Date.now(),
    lastConnectedAt: editing?.lastConnectedAt ?? 0
  }
  try {
    appStore.data = await window.api.saveServer({
      server,
      // 明文只在输入了新值时传递；未传沿用已存密文（密文由主进程维护，渲染层不再接触）
      plainPassword: form.password !== '' ? form.password : undefined,
      plainPassphrase: form.passphrase !== '' ? form.passphrase : undefined
    })
    message.success('已保存')
    emit('update:show', false)
  } catch (e) {
    message.error(`保存失败：${e instanceof Error ? e.message : String(e)}`)
  }
}

function onClosed(): void {
  emit('closed')
}
</script>

<template>
  <n-modal
    :show="show"
    @update:show="(v: boolean) => emit('update:show', v)"
    :on-after-leave="onClosed"
    preset="card"
    :title="serverId ? '编辑服务器' : '新建服务器'"
    style="width: 520px"
  >
    <n-form label-placement="left" label-width="88" size="small">
      <n-form-item label="名称">
        <n-input v-model:value="form.name" placeholder="如：生产-web-01" />
      </n-form-item>
      <n-form-item label="主机">
        <n-input v-model:value="form.host" placeholder="IP 或域名" />
      </n-form-item>
      <n-form-item label="端口">
        <n-input-number v-model:value="form.port" :min="1" :max="65535" style="width: 140px" />
      </n-form-item>
      <n-form-item label="用户名">
        <n-input v-model:value="form.username" />
      </n-form-item>
      <n-form-item label="认证方式">
        <n-radio-group v-model:value="form.authMethod">
          <n-radio-button value="password">密码</n-radio-button>
          <n-radio-button value="privateKey">私钥</n-radio-button>
        </n-radio-group>
      </n-form-item>
      <template v-if="form.authMethod === 'password'">
        <n-form-item label="密码">
          <n-input
            v-model:value="form.password"
            type="password"
            show-password-on="click"
            :placeholder="serverId ? '留空表示不修改' : ''"
          />
        </n-form-item>
      </template>
      <template v-else>
        <n-form-item label="私钥文件">
          <n-space style="width: 100%">
            <n-input v-model:value="form.privateKeyPath" placeholder="OpenSSH 私钥路径" />
            <n-button @click="pickKeyFile">浏览…</n-button>
          </n-space>
        </n-form-item>
        <n-form-item label="私钥口令">
          <n-input
            v-model:value="form.passphrase"
            type="password"
            show-password-on="click"
            :placeholder="serverId ? '留空表示不修改' : '无口令可留空'"
          />
        </n-form-item>
      </template>
      <n-form-item
        label="跳板机"
        :feedback="form.jumpServerId ? '经跳板机自身的端口/用户/密码登录中转，可多级链式' : undefined"
      >
        <n-select
          v-model:value="form.jumpServerId"
          :options="jumpOptions"
          clearable
          placeholder="直连（不使用跳板）"
        />
      </n-form-item>
      <n-form-item label="分组">
        <n-select v-model:value="form.groupId" :options="groupOptions" style="width: 200px" />
      </n-form-item>
      <n-form-item label="备注">
        <n-input v-model:value="form.remark" />
      </n-form-item>
    </n-form>

    <div v-if="testResult" class="test-result" :class="testResult.ok ? 'ok' : 'fail'">
      {{ testResult.ok ? '连接成功 ✓' : `连接失败：${testResult.error}` }}
    </div>

    <template #footer>
      <div class="footer">
        <n-button size="small" :loading="testing" @click="testConnection">测试连接</n-button>
        <div class="spacer" />
        <n-button size="small" @click="emit('update:show', false)">取消</n-button>
        <n-button size="small" type="primary" @click="save">保存</n-button>
      </div>
    </template>
  </n-modal>
</template>

<style scoped>
.footer {
  display: flex;
  align-items: center;
  gap: 8px;
}
.spacer {
  flex: 1;
}
.test-result {
  margin-top: 8px;
  padding: 6px 10px;
  border-radius: 4px;
  font-size: 12px;
}
.test-result.ok {
  color: var(--primary);
  background: rgba(24, 160, 88, 0.1);
}
.test-result.fail {
  color: var(--danger);
  background: rgba(208, 48, 80, 0.1);
}
</style>
