import { describe, expect, it } from 'vitest'
import { qcApplyParams, qcCommandList, qcParams } from '../src/renderer/src/utils/quick-command'

describe('qcCommandList 命令列表归一', () => {
  it('无 steps 时回落单命令', () => {
    expect(qcCommandList({ command: 'ls', steps: undefined })).toEqual(['ls'])
  })
  it('steps 为空数组时回落单命令（编辑中途清空不至于发不出去）', () => {
    expect(qcCommandList({ command: 'ls', steps: [] })).toEqual(['ls'])
  })
  it('有 steps 时忽略 command', () => {
    expect(qcCommandList({ command: 'ls', steps: ['a', 'b'] })).toEqual(['a', 'b'])
  })
})

describe('qcParams 占位符提取', () => {
  it('提取并按出现顺序去重（跨命令）', () => {
    expect(qcParams(['docker logs {c}', 'docker restart {c}', 'cd {dir}'])).toEqual(['c', 'dir'])
  })
  it('花括号内含空白/花括号的不算占位符', () => {
    expect(qcParams(['echo {a b}', 'echo {x{}', 'echo {}'])).toEqual([])
  })
  it('无占位符返回空数组', () => {
    expect(qcParams(['ls -la', 'uptime'])).toEqual([])
  })
})

describe('qcApplyParams 占位符替换', () => {
  it('替换已知占位符', () => {
    expect(qcApplyParams('docker restart {c} && tail {c}.log', { c: 'api' })).toBe(
      'docker restart api && tail api.log'
    )
  })
  it('未填写的占位符保留原样', () => {
    expect(qcApplyParams('cd {dir} && {c}', { dir: '/tmp' })).toBe('cd /tmp && {c}')
  })
})
