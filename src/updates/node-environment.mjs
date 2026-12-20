import { buildHarnessEnvironment } from '../dsh-runtime.mjs'
import { isCompatibleNodeVersion } from '../node-runtime.mjs'

// 更新/安装前的 Node 选择：当前 Node 满足 DSH 的 engines.node 就直接复用，
// 不满足时通过注入的 resolveNodeForRange 换一个兼容的系统/私有 Node，并重建 PATH。
export async function nodeEnvironmentForRequirement({
  nodeEnvironment,
  env,
  requiredRange,
  resolveNodeForRange,
  reportStatus,
}) {
  if (isCompatibleNodeVersion(nodeEnvironment.version, requiredRange)) {
    return { nodeEnvironment, env }
  }
  if (typeof resolveNodeForRange !== 'function') {
    throw new TypeError(`没有可用的 Node.js 准备方式，请手动安装满足 ${requiredRange} 的 Node.js。`)
  }
  reportStatus?.({
    message: '正在准备兼容的 Node.js',
    detail: `当前 ${nodeEnvironment.version} 不满足 DSH 要求的 ${requiredRange}`,
  })
  const next = await resolveNodeForRange(requiredRange)
  if (!next) throw new Error(`无法准备满足 ${requiredRange} 的 Node.js。`)
  return { nodeEnvironment: next, env: buildHarnessEnvironment(next) }
}
