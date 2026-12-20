import semver from 'semver'
import { FALLBACK_NODE_RANGE, normalizeNodeRange } from './node-requirement.mjs'
import { nodeArtifactFor } from './node-artifacts.mjs'
import { getNodeDistMirrors, getNodeDistRootMirrors } from './node-download.mjs'

// 当固定的基线私有 Node 不满足 DSH 声明的 engines.node 时，按官方发布索引动态
// 挑选一个满足范围的版本：优先最新 LTS，没有 LTS 时取满足范围的最高正式版。
// 索引只提供候选版本；归档完整性由同一版本的 SHASUMS256.txt 校验（来自官方源
// 或镜像，与下载走同一批 HTTPS 源）。

const NODE_INDEX_TIMEOUT_MS = 10_000
const NODE_SHASUMS_TIMEOUT_MS = 10_000
const RELEASE_PATTERN = /^\d+\.\d+\.\d+$/
const SHA256_PATTERN = /^[a-f0-9]{64}$/

export function parseNodeIndex(value) {
  if (!Array.isArray(value)) throw new Error('Node.js 版本索引格式无效')
  const rows = []
  for (const entry of value) {
    const clean = semver.clean(String(entry?.version ?? '').trim())
    if (!clean || !RELEASE_PATTERN.test(clean)) continue
    rows.push({ version: clean, lts: Boolean(entry?.lts) })
  }
  return rows
}

export function selectNodeRelease(index, requiredRange = FALLBACK_NODE_RANGE) {
  const range = normalizeNodeRange(requiredRange) ?? FALLBACK_NODE_RANGE
  const candidates = parseNodeIndex(index).filter((row) => semver.satisfies(row.version, range))
  if (candidates.length === 0) return null
  const lts = candidates.filter((row) => row.lts)
  return (lts.length > 0 ? lts : candidates).reduce(
    (best, row) => (best === null || semver.gt(row.version, best.version) ? row : best),
    null,
  )
}

export function parseSha256Sums(text) {
  const sums = new Map()
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const parts = trimmed.split(/\s+/)
    if (parts.length < 2) continue
    const [hash, file] = parts
    if (!SHA256_PATTERN.test(hash)) continue
    sums.set(file, hash)
  }
  return sums
}

async function fetchText(url, fetchImpl, timeoutMs) {
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) })
  if (!response?.ok) throw new Error(`HTTP ${response?.status ?? 'unknown'}`)
  return response.text()
}

export async function fetchNodeIndex({
  fetchImpl = globalThis.fetch,
  env = process.env,
} = {}) {
  let lastError = null
  for (const root of getNodeDistRootMirrors(env)) {
    try {
      const text = await fetchText(`${root}/index.json`, fetchImpl, NODE_INDEX_TIMEOUT_MS)
      return parseNodeIndex(JSON.parse(text))
    } catch (error) {
      lastError = error
    }
  }
  const reason = lastError instanceof Error ? lastError.message : String(lastError ?? '未知错误')
  throw new Error(`无法获取 Node.js 版本索引：${reason}`)
}

export async function fetchNodeArchiveSha256({
  fetchImpl = globalThis.fetch,
  env = process.env,
  version,
  file,
}) {
  let lastError = null
  for (const baseUrl of getNodeDistMirrors(env, version)) {
    try {
      const text = await fetchText(`${baseUrl}/SHASUMS256.txt`, fetchImpl, NODE_SHASUMS_TIMEOUT_MS)
      const sums = parseSha256Sums(text)
      const sha256 = sums.get(file) ?? sums.get(`./${file}`)
      if (sha256) return { baseUrl, sha256 }
      lastError = new Error(`SHASUMS256.txt 缺少 ${file}`)
    } catch (error) {
      lastError = error
    }
  }
  const reason = lastError instanceof Error ? lastError.message : String(lastError ?? '未知错误')
  throw new Error(`无法获取 ${file} 的 SHA-256 校验值：${reason}`)
}

export async function resolveDynamicNodeArtifact({
  fetchImpl = globalThis.fetch,
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  requiredRange = FALLBACK_NODE_RANGE,
} = {}) {
  const index = await fetchNodeIndex({ fetchImpl, env })
  const release = selectNodeRelease(index, requiredRange)
  if (!release) {
    throw new Error(
      `Node.js 官方索引中没有满足 ${requiredRange} 的版本，请手动安装满足要求的 Node.js。`,
    )
  }
  const artifact = nodeArtifactFor(release.version, platform, arch)
  const { baseUrl, sha256 } = await fetchNodeArchiveSha256({
    fetchImpl,
    env,
    version: release.version,
    file: artifact.file,
  })
  return {
    artifact: { ...artifact, version: release.version, sha256 },
    baseUrl,
  }
}
