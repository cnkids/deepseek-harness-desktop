import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { stripTrailingSlashes } from '../dsh-registry.mjs'
import { isAllowedRegistryUrl } from '../registry-url.mjs'
import {
  MANAGED_NODE_VERSION,
  NODE_DOWNLOAD_TIMEOUT_MS,
} from './node-artifacts.mjs'

const NODE_MIRROR_PROBE_TIMEOUT_MS = 5_000

export async function sha256File(filePath) {
  const hash = createHash('sha256')
  await pipeline(createReadStream(filePath), hash)
  return hash.digest('hex')
}

// 并发尝试所有候选源：谁先成功就用谁，其余请求的结果忽略；全部失败才报错。
// 用于国内网络：不必等官方源超时后再切换到国内镜像。
export function firstSuccessful(candidates, attempt) {
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return Promise.reject(new Error('没有可用的下载源。'))
  }
  return new Promise((resolve, reject) => {
    let pending = candidates.length
    let lastError = null
    let settled = false
    for (const candidate of candidates) {
      Promise.resolve()
        .then(() => attempt(candidate))
        .then((value) => {
          if (settled) return
          settled = true
          resolve(value)
        })
        .catch((error) => {
          lastError = error
          pending -= 1
          if (!settled && pending === 0) reject(lastError ?? new Error('所有下载源都不可用。'))
        })
    }
  })
}

export async function downloadArchive(
  url,
  destination,
  fetchImpl,
  onProgress,
  timeoutMs = NODE_DOWNLOAD_TIMEOUT_MS,
) {
  const signal = AbortSignal.timeout(timeoutMs)
  let response
  try {
    response = await fetchImpl(url, { redirect: 'follow', signal })
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError'
    throw new Error(
      timedOut
        ? `下载 Node.js 超时(超过 ${Math.round(timeoutMs / 60_000)} 分钟),请检查网络后重试。`
        : `下载 Node.js 失败：${reason}`,
    )
  }
  if (!response.ok || !response.body) {
    throw new Error(`下载 Node.js 失败：HTTP ${response.status}`)
  }
  const total = Number(response.headers.get('content-length')) || 0
  let received = 0
  const source = Readable.fromWeb(response.body)
  source.on('data', (chunk) => {
    received += chunk.length
    onProgress?.({ phase: 'download', received, total })
  })
  try {
    await pipeline(source, createWriteStream(destination, { flags: 'wx' }), { signal })
  } catch (error) {
    if (error?.name === 'AbortError' || error?.name === 'TimeoutError') {
      throw new Error(`下载 Node.js 超时(超过 ${Math.round(timeoutMs / 60_000)} 分钟),请检查网络后重试。`)
    }
    throw error
  }
}

// Node.js 发行根的镜像顺序（不含 /vX.Y.Z）：官方源优先，国内镜像兜底；
// DSH_DESKTOP_NODE_MIRROR 可指向内网镜像根目录并排在最前。
export function getNodeDistRootMirrors(env = process.env) {
  const roots = [
    'https://nodejs.org/dist',
    'https://cdn.npmmirror.com/binaries/node',
  ]
  const override = env.DSH_DESKTOP_NODE_MIRROR?.trim()
  if (!override) return roots
  // 镜像决定下载哪个 Node.js 运行时，属于供应链入口：只接受 https（本机 http
  // 私有源例外），否则忽略并回退到内置源。
  const base = stripTrailingSlashes(override)
  if (!isAllowedRegistryUrl(base)) {
    console.warn('[node] 忽略不安全的 DSH_DESKTOP_NODE_MIRROR（仅接受 https，或本机 http 源）')
    return roots
  }
  // 允许旧写法带版本目录（.../v24.12.0）：折叠成镜像根，由调用方按目标版本
  // 拼接 /vX.Y.Z，避免动态版本时出现 /vX/vY 这种重复路径。
  const versionSuffix = /\/v\d+\.\d+\.\d+$/.exec(base)
  return [versionSuffix ? base.slice(0, versionSuffix.index) : base, ...roots]
}

// 指定版本的发行目录镜像列表。默认版本沿用导出的常量，方便旧调用方与测试。
export function getNodeDistMirrors(env = process.env, version = MANAGED_NODE_VERSION) {
  return getNodeDistRootMirrors(env).map((root) => `${root}/v${version}`)
}

// 用体积很小的 SHASUMS256.txt 做探测，避免在不可达的源上白等十分钟下载超时。
export async function resolveNodeDistMirror({
  fetchImpl = globalThis.fetch,
  env = process.env,
  version = MANAGED_NODE_VERSION,
  probeTimeoutMs = NODE_MIRROR_PROBE_TIMEOUT_MS,
} = {}) {
  const mirrors = getNodeDistMirrors(env, version)
  try {
    return await firstSuccessful(mirrors, async (baseUrl) => {
      const response = await fetchImpl(`${baseUrl}/SHASUMS256.txt`, {
        method: 'HEAD',
        signal: AbortSignal.timeout(probeTimeoutMs),
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      return baseUrl
    })
  } catch {
    // 全部不可达时仍返回首选源，让下载阶段给出更具体的报错。
    return mirrors[0]
  }
}
