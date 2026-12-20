import { mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import {
  MANAGED_NODE_VERSION,
  getNodeArtifact,
  isCompatibleNodeVersion,
  managedNodeInstallDirectory,
} from './node/node-artifacts.mjs'
import { FALLBACK_NODE_RANGE } from './node/node-requirement.mjs'
import { resolveDynamicNodeArtifact } from './node/node-selection.mjs'
import { findCompatibleSystemNode } from './node/node-discovery.mjs'
import {
  downloadArchive,
  resolveNodeDistMirror,
  sha256File,
} from './node/node-download.mjs'
import {
  assertManagedRuntime,
  extractArchive,
  findInstalledManagedNode,
} from './node/node-extract.mjs'

// 公共 API 门面：导出名与拆分前逐一对应，测试与其它模块继续从这里导入即可。
export {
  FALLBACK_NODE_RANGE,
  MANAGED_NODE_VERSION,
  NODE_DIST_BASE_URL,
  NODE_DIST_MIRRORS,
  NODE_DOWNLOAD_TIMEOUT_MS,
  REQUIRED_NODE_RANGE,
  getNodeArtifact,
  isCompatibleNodeVersion,
  nodeArtifactFor,
  normalizeNodeRange,
  resolveNodeRequirement,
} from './node/node-artifacts.mjs'
export {
  fetchNodeArchiveSha256,
  fetchNodeIndex,
  parseNodeIndex,
  parseSha256Sums,
  resolveDynamicNodeArtifact,
  selectNodeRelease,
} from './node/node-selection.mjs'
export {
  findCompatibleSystemNode,
  inspectNodeInstallation,
} from './node/node-discovery.mjs'
export {
  downloadArchive,
  getNodeDistMirrors,
  resolveNodeDistMirror,
} from './node/node-download.mjs'
export {
  findInstalledManagedNode,
  validateTarEntry,
  validateZipEntry,
} from './node/node-extract.mjs'

export async function ensureManagedNode({
  runtimeRoot,
  platform = process.platform,
  arch = process.arch,
  fetchImpl = globalThis.fetch,
  onProgress,
  env = process.env,
  requiredRange = FALLBACK_NODE_RANGE,
}) {
  const installed = await findInstalledManagedNode({
    runtimeRoot,
    platform,
    arch,
    requiredRange,
  })
  if (installed) return installed

  // 固定的基线版本满足要求时用写死 SHA-256 的已知产物；不满足时才按 DSH 的
  // engines.node 动态挑选版本，并用该版本的 SHASUMS256.txt 校验归档。
  let artifact
  let baseUrl
  if (isCompatibleNodeVersion(MANAGED_NODE_VERSION, requiredRange)) {
    artifact = { ...getNodeArtifact(platform, arch), version: MANAGED_NODE_VERSION }
    baseUrl = await resolveNodeDistMirror({ fetchImpl, env, version: MANAGED_NODE_VERSION })
  } else {
    ({ artifact, baseUrl } = await resolveDynamicNodeArtifact({
      fetchImpl,
      env,
      platform,
      arch,
      requiredRange,
    }))
  }
  const installDir = managedNodeInstallDirectory(runtimeRoot, platform, arch, artifact.version)

  await mkdir(runtimeRoot, { recursive: true })
  const stagingRoot = await mkdtemp(path.join(runtimeRoot, '.node-install-'))
  const archivePath = path.join(stagingRoot, artifact.file)
  const extractDir = path.join(stagingRoot, 'extracted')

  try {
    onProgress?.({
      phase: 'download-start',
      file: artifact.file,
      source: baseUrl === `https://nodejs.org/dist/v${artifact.version}` ? 'official' : 'mirror',
    })
    await downloadArchive(`${baseUrl}/${artifact.file}`, archivePath, fetchImpl, onProgress)

    onProgress?.({ phase: 'verify' })
    const actualHash = await sha256File(archivePath)
    if (actualHash !== artifact.sha256) {
      throw new Error(`Node.js 安装包校验失败：期望 ${artifact.sha256}，实际 ${actualHash}`)
    }

    onProgress?.({ phase: 'extract' })
    const extractedRuntime = await extractArchive(artifact, archivePath, extractDir)
    await assertManagedRuntime(extractedRuntime, platform, requiredRange)
    await rename(extractedRuntime, installDir)
    return await assertManagedRuntime(installDir, platform, requiredRange)
  } finally {
    await rm(stagingRoot, { recursive: true, force: true })
  }
}

export async function resolveNodeEnvironment(options) {
  // 优先使用兼容的系统 Node.js（这也是 README「环境自适应」承诺的行为）：dsh
  // 会因此装进用户自己的全局 npm 环境，用户在自己的终端里就能直接执行 dsh。
  // 私有 runtime 只是没有兼容系统 Node 时的兜底；此前它被无条件优先复用，导致
  // 先装了 Node.js 的机器依然拿不到 dsh 命令。
  // 冷启动才会走到这里：有启动缓存时 launchHarness 直接复用上次结果。
  const system = await findCompatibleSystemNode(options)
  if (system) {
    await pruneManagedRuntimes({ ...options, keepVersion: null })
    return system
  }

  const managed = await findInstalledManagedNode(options)
  if (managed) {
    await pruneManagedRuntimes({ ...options, keepVersion: managed.version })
    return managed
  }

  const installed = await ensureManagedNode(options)
  await pruneManagedRuntimes({ ...options, keepVersion: installed.version })
  return installed
}

// 清理私有 Node.js runtime 目录：只保留当前正在使用的那一个版本，删除同一平台
// 其它 node-vX.Y.Z 目录，以及异常退出留下的 .node-install-* 暂存目录。
// 删除失败（例如 Windows 上有进程占用）静默跳过，下次启动再试。
export async function pruneManagedRuntimes({
  runtimeRoot,
  platform = process.platform,
  arch = process.arch,
  keepVersion = null,
}) {
  let entries
  try {
    entries = await readdir(runtimeRoot, { withFileTypes: true })
  } catch {
    return []
  }
  const keepDir = keepVersion
    ? path.resolve(managedNodeInstallDirectory(runtimeRoot, platform, arch, keepVersion))
    : null
  const removable = entries
    .filter((entry) => entry.isDirectory())
    .filter((entry) => {
      if (entry.name.startsWith('.node-install-')) return true
      const match = /^node-v(\d+\.\d+\.\d+)-(.+)$/.exec(entry.name)
      return match?.[2] === `${platform}-${arch}`
    })
    .map((entry) => ({ name: entry.name, fullPath: path.resolve(runtimeRoot, entry.name) }))
    .filter(({ fullPath }) => !keepDir || fullPath !== keepDir)
  const results = await Promise.all(
    removable.map(async ({ name, fullPath }) => {
      try {
        await rm(fullPath, { recursive: true, force: true })
        return name
      } catch {
        // 被占用或权限不足：保留，下次启动再清理。
        return null
      }
    }),
  )
  return results.filter((name) => name !== null)
}
