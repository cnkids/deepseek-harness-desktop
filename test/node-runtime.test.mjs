import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, rm, symlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import {
  MANAGED_NODE_VERSION,
  REQUIRED_NODE_RANGE,
  downloadArchive,
  findCompatibleSystemNode,
  findInstalledManagedNode,
  getNodeArtifact,
  pruneManagedRuntimes,
  inspectNodeInstallation,
  isCompatibleNodeVersion,
  resolveNodeEnvironment,
  validateTarEntry,
  validateZipEntry,
} from '../src/node-runtime.mjs'

test('accepts the Node versions supported by DeepSeek Harness', () => {
  assert.equal(isCompatibleNodeVersion('v22.19.0'), true)
  assert.equal(isCompatibleNodeVersion('22.22.1'), true)
  assert.equal(isCompatibleNodeVersion('v24.0.0'), true)
  assert.equal(isCompatibleNodeVersion('v26.1.0'), true)
})

test('rejects incompatible or malformed Node versions', () => {
  assert.equal(isCompatibleNodeVersion('v22.18.0'), false)
  assert.equal(isCompatibleNodeVersion('v20.19.0'), false)
  assert.equal(isCompatibleNodeVersion('not-a-version'), false)
})

test('maps every supported desktop platform and architecture to a verified artifact', () => {
  for (const platform of ['darwin', 'linux', 'win32']) {
    for (const arch of ['x64', 'arm64']) {
      const artifact = getNodeArtifact(platform, arch)
      assert.match(artifact.file, new RegExp(`node-v${MANAGED_NODE_VERSION}`))
      assert.match(artifact.sha256, /^[a-f0-9]{64}$/)
      assert.ok(['tar.gz', 'zip'].includes(artifact.archive))
    }
  }
})

test('rejects unsupported private-runtime targets with an actionable error', () => {
  assert.throws(
    () => getNodeArtifact('linux', 'riscv64'),
    new RegExp(`请安装满足 ${REQUIRED_NODE_RANGE.replaceAll('+', '\\+')}`),
  )
})

test('rejects ZIP traversal, absolute paths, drive paths, and symlinks by path', () => {
  const root = '/tmp/safe-node-runtime'
  assert.throws(() => validateZipEntry('../escape', root), /不安全路径/)
  assert.throws(() => validateZipEntry('/absolute/path', root), /不安全路径/)
  assert.throws(() => validateZipEntry('C:\\escape\\node.exe', root), /不安全路径/)
  assert.equal(
    validateZipEntry('node-v24/bin/node', root).destination,
    path.resolve(root, 'node-v24/bin/node'),
  )
})

test('detects the current development Node installation when npm is available', async () => {
  const installation = await inspectNodeInstallation(process.execPath, process.platform)
  assert.ok(installation)
  assert.equal(installation.source, 'system')
  assert.equal(installation.nodePath, process.execPath)
  assert.match(installation.npxCliPath, /npx-cli\.js$/)
})

// 启动缓存复核用这条路径：不拉登录 shell 也要能找到系统 Node（CI 与开发机都把
// node 放在 PATH 上），否则缓存里的私有 runtime 会被一直沿用。
test('finds a compatible system Node without probing a login shell', async () => {
  const installation = await findCompatibleSystemNode({ loginShell: false })
  assert.ok(installation)
  assert.equal(installation.source, 'system')
})

test('reuses an already installed managed runtime without system discovery', async (t) => {
  if (process.platform === 'win32') return t.skip('假 node 是 POSIX shell 脚本，Windows 上跳过')

  const current = await inspectNodeInstallation(process.execPath, process.platform)
  assert.ok(current)
  const root = await mkdtemp(path.join(os.tmpdir(), 'managed-node-cache-'))
  const runtimeDir = path.join(
    root,
    `node-v${MANAGED_NODE_VERSION}-${process.platform}-${process.arch}`,
  )
  try {
    await mkdir(path.join(runtimeDir, 'bin'), { recursive: true })
    await mkdir(path.join(runtimeDir, 'lib', 'node_modules', 'npm', 'bin'), {
      recursive: true,
    })
    await symlink(process.execPath, path.join(runtimeDir, 'bin', 'node'))
    await symlink(
      current.npxCliPath,
      path.join(runtimeDir, 'lib', 'node_modules', 'npm', 'bin', 'npx-cli.js'),
    )

    const installation = await findInstalledManagedNode({
      runtimeRoot: root,
      platform: process.platform,
      arch: process.arch,
    })
    assert.ok(installation)
    assert.equal(installation.source, 'managed')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('prefers a compatible system Node over an installed managed runtime', async (t) => {
  if (process.platform === 'win32') return t.skip('假 node 是 POSIX shell 脚本，Windows 上跳过')

  const current = await inspectNodeInstallation(process.execPath, process.platform)
  assert.ok(current)
  const root = await mkdtemp(path.join(os.tmpdir(), 'managed-node-order-'))
  const runtimeDir = path.join(
    root,
    `node-v${MANAGED_NODE_VERSION}-${process.platform}-${process.arch}`,
  )
  try {
    await mkdir(path.join(runtimeDir, 'bin'), { recursive: true })
    await mkdir(path.join(runtimeDir, 'lib', 'node_modules', 'npm', 'bin'), {
      recursive: true,
    })
    await symlink(process.execPath, path.join(runtimeDir, 'bin', 'node'))
    await symlink(
      current.npxCliPath,
      path.join(runtimeDir, 'lib', 'node_modules', 'npm', 'bin', 'npx-cli.js'),
    )

    const installation = await resolveNodeEnvironment({
      runtimeRoot: root,
      platform: process.platform,
      arch: process.arch,
    })
    // 即便私有 runtime 可用，有兼容的系统 Node.js 时也要用它：dsh 才会装进
    // 用户自己的全局 npm 环境，用户才能在自己的终端里执行 dsh 命令。
    assert.ok(installation)
    assert.equal(installation.source, 'system')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('keeps an explicit Node override ahead of a cached managed runtime', async (t) => {
  if (process.platform === 'win32') return t.skip('假 node 是 POSIX shell 脚本，Windows 上跳过')

  const current = await inspectNodeInstallation(process.execPath, process.platform)
  assert.ok(current)
  const root = await mkdtemp(path.join(os.tmpdir(), 'managed-node-override-'))
  const runtimeDir = path.join(
    root,
    `node-v${MANAGED_NODE_VERSION}-${process.platform}-${process.arch}`,
  )
  const previousOverride = process.env.DSH_DESKTOP_NODE
  try {
    await mkdir(path.join(runtimeDir, 'bin'), { recursive: true })
    await mkdir(path.join(runtimeDir, 'lib', 'node_modules', 'npm', 'bin'), {
      recursive: true,
    })
    await symlink(process.execPath, path.join(runtimeDir, 'bin', 'node'))
    await symlink(
      current.npxCliPath,
      path.join(runtimeDir, 'lib', 'node_modules', 'npm', 'bin', 'npx-cli.js'),
    )

    process.env.DSH_DESKTOP_NODE = process.execPath
    const installation = await resolveNodeEnvironment({
      runtimeRoot: root,
      platform: process.platform,
      arch: process.arch,
    })
    assert.ok(installation)
    assert.equal(installation.source, 'system')
    assert.equal(installation.nodePath, process.execPath)
  } finally {
    if (previousOverride === undefined) delete process.env.DSH_DESKTOP_NODE
    else process.env.DSH_DESKTOP_NODE = previousOverride
    await rm(root, { recursive: true, force: true })
  }
})

test('rejects tar path traversal, absolute paths, links, and device entries', () => {
  const fileEntry = { type: 'File' }
  assert.equal(validateTarEntry('node-v24/bin/node', fileEntry), true)
  assert.equal(validateTarEntry('node-v24/lib/node_modules/npm/bin/npx-cli.js', fileEntry), true)
  assert.throws(() => validateTarEntry('../escape', fileEntry), /不安全路径/)
  assert.throws(() => validateTarEntry('/absolute/path', fileEntry), /不安全路径/)
  assert.throws(() => validateTarEntry('C:\\escape\\node.exe', fileEntry), /不安全路径/)
  for (const type of ['SymbolicLink', 'Link', 'CharacterDevice', 'BlockDevice', 'FIFO']) {
    assert.throws(
      () => validateTarEntry('node-v24/bin/node', { type }),
      /不允许的条目类型/,
      type,
    )
  }
})

test('downloadArchive fails fast when the remote never answers', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'node-archive-timeout-'))
  const destination = path.join(directory, 'node.tar.gz')
  try {
    const fetchImpl = (_url, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted.', 'TimeoutError'))
        })
      })
    await assert.rejects(
      downloadArchive(
        'https://nodejs.example/node.tar.gz',
        destination,
        fetchImpl,
        undefined,
        80,
      ),
      /超时/,
    )
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('downloadArchive aborts a stalled response body', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'node-archive-body-timeout-'))
  const destination = path.join(directory, 'node.tar.gz')
  try {
    const fetchImpl = async () =>
      new Response(new ReadableStream({ start() { /* never emits data */ } }))
    await assert.rejects(
      downloadArchive(
        'https://nodejs.example/node.tar.gz',
        destination,
        fetchImpl,
        undefined,
        80,
      ),
      /超时/,
    )
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('prunes old private Node runtimes and keeps only the one in use', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'managed-node-prune-'))
  const platform = process.platform
  const arch = process.arch
  const keep = `node-v24.24.0-${platform}-${arch}`
  const stale = `node-v26.15.1-${platform}-${arch}`
  const otherPlatform = `node-v24.24.0-${platform}-other`
  const staging = '.node-install-crashed'
  try {
    await Promise.all([
      mkdir(path.join(root, keep), { recursive: true }),
      mkdir(path.join(root, stale), { recursive: true }),
      mkdir(path.join(root, otherPlatform), { recursive: true }),
      mkdir(path.join(root, staging), { recursive: true }),
      mkdir(path.join(root, 'unrelated'), { recursive: true }),
    ])

    const removed = await pruneManagedRuntimes({
      runtimeRoot: root,
      platform,
      arch,
      keepVersion: '24.24.0',
    })

    assert.deepEqual(removed.sort(), [staging, stale].sort())
    const left = await readdir(root)
    assert.deepEqual(left.sort(), [keep, otherPlatform, 'unrelated'].sort())
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('prunes every private Node runtime when a system Node is in use', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'managed-node-prune-system-'))
  const platform = process.platform
  const arch = process.arch
  const managed = `node-v24.24.0-${platform}-${arch}`
  try {
    await mkdir(path.join(root, managed), { recursive: true })
    await mkdir(path.join(root, 'node-v26.15.1-other-arch'), { recursive: true })

    const removed = await pruneManagedRuntimes({ runtimeRoot: root, platform, arch })

    assert.deepEqual(removed, [managed])
    assert.deepEqual(await readdir(root), ['node-v26.15.1-other-arch'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('pruning a missing runtime directory is a no-op', async () => {
  const root = path.join(os.tmpdir(), 'managed-node-prune-missing')
  assert.deepEqual(
    await pruneManagedRuntimes({ runtimeRoot: path.join(root, 'missing'), keepVersion: null }),
    [],
  )
})

test('pruning reports an empty removal list for an empty runtime directory', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'managed-node-prune-empty-'))
  try {
    assert.deepEqual(await pruneManagedRuntimes({ runtimeRoot: root, keepVersion: null }), [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
