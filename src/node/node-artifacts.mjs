import { access } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import semver from 'semver'
import {
  FALLBACK_NODE_RANGE,
  REQUIRED_NODE_RANGE,
  normalizeNodeRange,
} from './node-requirement.mjs'

export {
  FALLBACK_NODE_RANGE,
  REQUIRED_NODE_RANGE,
  normalizeNodeRange,
  resolveNodeRequirement,
} from './node-requirement.mjs'

const execFileAsync = promisify(execFile)

// 已固定的「基线」私有 Node 版本：DSH 要求它时无需联网查版本索引，直接用写死的
// SHA-256 校验；要求超出它时由 node-selection.mjs 按 DSH 的 engines.node 动态挑选。
export const MANAGED_NODE_VERSION = '24.24.0'
// 官方源优先，国内镜像兜底：访问不了 nodejs.org 的机器会在探测阶段就切到镜像，
// 镜像内容与官方一致（SHA-256 相同），因此校验逻辑不受影响。
export const NODE_DIST_MIRRORS = Object.freeze([
  `https://nodejs.org/dist/v${MANAGED_NODE_VERSION}`,
  `https://cdn.npmmirror.com/binaries/node/v${MANAGED_NODE_VERSION}`,
])
export const NODE_DIST_BASE_URL = NODE_DIST_MIRRORS[0]
export const NODE_DOWNLOAD_TIMEOUT_MS = 10 * 60_000

const NODE_ARTIFACTS = Object.freeze({
  'darwin-arm64': {
    file: `node-v${MANAGED_NODE_VERSION}-darwin-arm64.tar.gz`,
    sha256: 'a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14',
    archive: 'tar.gz',
  },
  'darwin-x64': {
    file: `node-v${MANAGED_NODE_VERSION}-darwin-x64.tar.gz`,
    sha256: '584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272',
    archive: 'tar.gz',
  },
  'linux-arm64': {
    file: `node-v${MANAGED_NODE_VERSION}-linux-arm64.tar.gz`,
    sha256: 'b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8',
    archive: 'tar.gz',
  },
  'linux-x64': {
    file: `node-v${MANAGED_NODE_VERSION}-linux-x64.tar.gz`,
    sha256: 'dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937',
    archive: 'tar.gz',
  },
  'win32-arm64': {
    file: `node-v${MANAGED_NODE_VERSION}-win-arm64.zip`,
    sha256: 'e182bd1026a6811c5ef22d8380dcc0bbb78006f752ee911f830f9b418e0da22f',
    archive: 'zip',
  },
  'win32-x64': {
    file: `node-v${MANAGED_NODE_VERSION}-win-x64.zip`,
    sha256: '97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc',
    archive: 'zip',
  },
})

export function getNodeArtifact(platform = process.platform, arch = process.arch) {
  const artifact = NODE_ARTIFACTS[`${platform}-${arch}`]
  if (!artifact) {
    throw new Error(
      `暂不支持为 ${platform}/${arch} 自动安装私有 Node.js；请安装满足 ${REQUIRED_NODE_RANGE} 的系统 Node.js。`,
    )
  }
  return artifact
}

export function isCompatibleNodeVersion(rawVersion, requiredRange = FALLBACK_NODE_RANGE) {
  const cleaned = semver.clean(String(rawVersion).trim())
  if (!cleaned) return false
  return semver.satisfies(cleaned, normalizeNodeRange(requiredRange) ?? FALLBACK_NODE_RANGE)
}

// 动态选出的 Node 版本用同一套命名规则拼归档名（平台/架构/扩展名）。
export function nodeArtifactFor(version, platform = process.platform, arch = process.arch) {
  const cleaned = semver.clean(String(version ?? ''))
  if (!cleaned || !/^\d+\.\d+\.\d+$/.test(cleaned)) {
    throw new Error(`无效的 Node.js 版本：${version}`)
  }
  // 官方发行文件名用 win-x64/win-arm64，而不是 Node process.platform 的 win32。
  const platformName = platform === 'win32' ? 'win' : platform
  const archive = platform === 'win32' ? 'zip' : 'tar.gz'
  return { file: `node-v${cleaned}-${platformName}-${arch}.${archive}`, archive }
}

export function managedNpxCliRelativePath(platform = process.platform) {
  return platform === 'win32'
    ? path.join('node_modules', 'npm', 'bin', 'npx-cli.js')
    : path.join('lib', 'node_modules', 'npm', 'bin', 'npx-cli.js')
}

export function managedNodeInstallDirectory(
  runtimeRoot,
  platform = process.platform,
  arch = process.arch,
  version = MANAGED_NODE_VERSION,
) {
  return path.join(runtimeRoot, `node-v${version}-${platform}-${arch}`)
}

// 下面两个是本模块导出的共享底层工具：探测与解压都需要「文件是否存在」和
// 「执行命令取输出」，放在无依赖的产物层可以避免子模块之间互相引用。
export async function fileExists(filePath) {
  try {
    await access(filePath)
    return true
  } catch {
    return false
  }
}

export async function commandOutput(command, args, options = {}) {
  try {
    const { stdout } = await execFileAsync(command, args, {
      encoding: 'utf8',
      timeout: 6_000,
      windowsHide: true,
      ...options,
    })
    return stdout.trim()
  } catch {
    return ''
  }
}
