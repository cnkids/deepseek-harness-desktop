import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  DSH_INSTALL_TIMEOUT_MS,
  describeInstallFailure,
  findUserDshInstallation,
  inspectDshPackage,
  updateGlobalDsh,
} from '../src/dsh-runtime.mjs'

// 这些用例通过一个假的 node 可执行文件驱动 npm 全局查询路径，因此在
// Windows 上跳过（假 node 是 POSIX shell 脚本）。
const skipOnWindows = { skip: process.platform === 'win32' }

async function createFakeRuntime({ withGlobalInstall = true } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-runtime-'))
  const npmRoot = path.join(root, 'npm-root')
  const npmPrefix = path.join(root, 'npm-prefix')

  // npm 全局安装位置：@deepseek-ai/dsh
  if (withGlobalInstall) {
    const packageRoot = path.join(npmRoot, '@deepseek-ai', 'dsh')
    await mkdir(path.join(packageRoot, 'bin'), { recursive: true })
    await writeFile(
      path.join(packageRoot, 'package.json'),
      JSON.stringify({ name: '@deepseek-ai/dsh', version: '1.2.3', bin: { dsh: 'bin/dsh.js' } }),
    )
    await writeFile(path.join(packageRoot, 'bin', 'dsh.js'), '#!/usr/bin/env node\n')
  } else {
    await mkdir(npmRoot, { recursive: true })
  }

  // 假的 node：按参数回答 --version / npm root / npm prefix，其余静默成功，
  // 并把收到的参数写入日志以便断言 npm install 的开关。
  const fakeNode = path.join(root, 'fake-node')
  const logPath = path.join(root, 'fake-node.log')
  await writeFile(
    fakeNode,
    [
      '#!/bin/sh',
      'echo "$* registry=$npm_config_registry" >> "$FAKE_LOG"',
      'case "$*" in',
      '  *--version*) echo "v24.0.0" ;;',
      '  *"root --global"*) echo "$FAKE_NPM_ROOT" ;;',
      '  *"prefix --global"*) echo "$FAKE_NPM_PREFIX" ;;',
      '  *)',
      '    if [ -n "$FAKE_INSTALL_FAIL" ]; then',
      '      echo "npm warn deprecated node-domexception@1.0.0: Use your platform\'s native DOMException instead" >&2',
      '      echo "npm error code EPERM" >&2',
      '      echo "npm error syscall rename" >&2',
      '      exit 1',
      '    fi',
      '    if [ -n "$FAKE_INSTALL_DELAY" ]; then sleep "$FAKE_INSTALL_DELAY"; fi',
      '    exit 0',
      '    ;;',
      'esac',
      '',
    ].join('\n'),
  )
  // 只给当前用户可执行权限：测试用的假 node 不需要其他用户可读或可执行。
  await chmod(fakeNode, 0o700)

  // npm 自带入口：dsh-runtime 会从 npx-cli.js 的位置推导 npm-cli.js。
  const npmBin = path.join(npmPrefix, 'lib', 'node_modules', 'npm', 'bin')
  await mkdir(npmBin, { recursive: true })
  const npxCliPath = path.join(npmBin, 'npx-cli.js')
  await writeFile(npxCliPath, '// fake npx\n')
  await writeFile(path.join(npmBin, 'npm-cli.js'), '// fake npm\n')

  return {
    fakeNode,
    npxCliPath,
    npmRoot,
    npmPrefix,
    logPath,
    packageRoot: path.join(npmRoot, '@deepseek-ai', 'dsh'),
    nodeEnvironment: { source: 'system', version: '24.0.0', nodePath: fakeNode, npxCliPath },
    env: {
      ...process.env,
      FAKE_NPM_ROOT: npmRoot,
      FAKE_NPM_PREFIX: npmPrefix,
      FAKE_LOG: logPath,
    },
  }
}

test('finds the dsh package in the npm global root', skipOnWindows, async () => {
  const runtime = await createFakeRuntime()

  const installation = await findUserDshInstallation({
    nodeEnvironment: runtime.nodeEnvironment,
    platform: 'linux',
    env: runtime.env,
  })

  assert.equal(installation.source, 'global')
  assert.equal(installation.version, '1.2.3')
  assert.equal(installation.packageRoot, runtime.packageRoot)
  assert.equal(installation.binPath, path.join(runtime.packageRoot, 'bin', 'dsh.js'))
  assert.equal(installation.binDir, path.join(runtime.npmPrefix, 'bin'))
})

test('returns null when the global root has no dsh package', skipOnWindows, async () => {
  const runtime = await createFakeRuntime({ withGlobalInstall: false })

  const installation = await findUserDshInstallation({
    nodeEnvironment: runtime.nodeEnvironment,
    platform: 'linux',
    env: runtime.env,
    includePath: false,
  })

  assert.equal(installation, null)
})

test('updates the global dsh and re-inspects the installation', skipOnWindows, async () => {
  const runtime = await createFakeRuntime()

  const installation = await updateGlobalDsh({
    nodeEnvironment: runtime.nodeEnvironment,
    version: '1.2.3',
    platform: 'linux',
    env: runtime.env,
  })

  assert.equal(installation.version, '1.2.3')
  assert.equal(installation.binDir, path.join(runtime.npmPrefix, 'bin'))
})

test('passes the resolved registry to npm through the environment', skipOnWindows, async () => {
  const runtime = await createFakeRuntime()

  await updateGlobalDsh({
    nodeEnvironment: runtime.nodeEnvironment,
    version: '1.2.3',
    platform: 'linux',
    env: runtime.env,
    registry: 'https://registry.npmmirror.com',
  })

  const log = await readFile(runtime.logPath, 'utf8')
  assert.match(log, /registry=https:\/\/registry\.npmmirror\.com/)
})

test('gives a cold npm install far more than the former five-minute ceiling', () => {
  assert.ok(DSH_INSTALL_TIMEOUT_MS >= 15 * 60_000, '冷缓存实测约 4 分钟，总时限必须留足余量')
})

// npm 11.21 的 allowScripts 策略里，未列入白名单的依赖脚本只是告警、默认照常
// 执行，只有用户显式拒绝（false）才跳过。应用不能传 --allow-scripts 或
// --dangerously-allow-all-scripts，否则会覆盖用户 .npmrc 里的策略（含显式拒绝）。
test('leaves the npm allowScripts policy to npm and the user configuration', skipOnWindows, async () => {
  const runtime = await createFakeRuntime()

  await updateGlobalDsh({
    nodeEnvironment: runtime.nodeEnvironment,
    version: '1.2.3',
    platform: 'linux',
    env: runtime.env,
  })

  const log = await readFile(runtime.logPath, 'utf8')
  const installLine = log.split('\n').find((line) => line.includes(' install '))
  assert.ok(installLine, 'npm install 应被调用')
  assert.match(installLine, /install --global @deepseek-ai\/dsh@1\.2\.3/)
  assert.equal(installLine.includes('--allow-scripts'), false)
  assert.equal(installLine.includes('--dangerously-allow-all-scripts'), false)
})

test('shows the npm error lines instead of burying them under deprecation warnings', skipOnWindows, async () => {
  const runtime = await createFakeRuntime()

  const error = await updateGlobalDsh({
    nodeEnvironment: runtime.nodeEnvironment,
    version: '1.2.3',
    platform: 'linux',
    env: { ...runtime.env, FAKE_INSTALL_FAIL: '1' },
  }).catch((reason) => reason)

  assert.match(error.message, /npm 安装失败（退出码 1）/)
  assert.match(error.message, /npm error code EPERM\nnpm error syscall rename/)
  assert.equal(error.message.includes('deprecated'), false, '弃用警告不该淹没真正的失败原因')
  assert.equal(error.message.includes('Command failed'), false, '不再把整条命令行甩给用户')
})

test('reports a killed install as a timeout with actionable wording', skipOnWindows, async () => {
  const runtime = await createFakeRuntime()

  await assert.rejects(
    updateGlobalDsh({
      nodeEnvironment: runtime.nodeEnvironment,
      version: '1.2.3',
      platform: 'linux',
      env: { ...runtime.env, FAKE_INSTALL_DELAY: '10' },
      timeoutMs: 150,
    }),
    (error) => {
      assert.match(error.message, /npm 安装超时/)
      assert.equal(error.message.includes('Command failed'), false)
      return true
    },
  )
})

test('summarizes npm failures, distinguishes timeouts, and redacts registry credentials', () => {
  const timeout = describeInstallFailure({ killed: true, code: null }, DSH_INSTALL_TIMEOUT_MS)
  assert.match(timeout.message, /npm 安装超时：超过 20 分钟/)
  assert.match(timeout.message, /检查网络后重试/)
  assert.match(timeout.message, /重试通常更快/)

  // 有些 Node 版本超时时 code 是 undefined 而不是 null；带字符串 code 的错误
  // （例如 maxBuffer 超限）不能被误报成超时。
  assert.match(
    describeInstallFailure({ killed: true, code: undefined, signal: 'SIGTERM' }).message,
    /npm 安装超时/,
  )
  const maxBuffer = describeInstallFailure({
    killed: true,
    code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
    stderr: '',
  })
  assert.equal(maxBuffer.message, 'npm 安装失败（ERR_CHILD_PROCESS_STDIO_MAXBUFFER）')
  assert.equal(maxBuffer.message.includes('超时'), false)

  const failed = describeInstallFailure({
    code: 1,
    killed: false,
    stderr: [
      "npm warn deprecated node-domexception@1.0.0: Use your platform's native DOMException instead",
      'npm error code EPERM',
      'npm error syscall rename',
      'npm error path https://alice:s3cret@registry.example/internal',
    ].join('\n'),
  })
  assert.match(failed.message, /^npm 安装失败（退出码 1）：\n/)
  assert.match(failed.message, /npm error code EPERM\nnpm error syscall rename/)
  assert.equal(failed.message.includes('deprecated'), false)
  assert.equal(failed.message.includes('s3cret'), false, '源地址里的凭据必须脱敏')
  assert.match(failed.message, /https:\/\/registry\.example\/internal/)

  // 没有任何 npm error 行时退回 stderr 末尾，仍要让人看到点什么。
  const fallback = describeInstallFailure({ code: 2, killed: false, stderr: 'something odd\n' })
  assert.equal(fallback.message, 'npm 安装失败（退出码 2）：\nsomething odd')
})

// 安全守卫：版本号来自软件源，必须在拼进 npm 安装参数之前再次校验，非法值直接拒绝。
test('rejects a version that is not valid semver before calling npm', skipOnWindows, async () => {
  const runtime = await createFakeRuntime()

  await assert.rejects(
    updateGlobalDsh({
      nodeEnvironment: runtime.nodeEnvironment,
      version: '1.2.3 || rm -rf /',
      platform: 'linux',
      env: runtime.env,
    }),
    /无效的 Harness 版本号/,
  )

  const log = await readFile(runtime.logPath, 'utf8').catch(() => '')
  assert.equal(log.includes('install'), false, 'npm 不该被调用')
})

test('rejects packages that are not dsh or have no usable bin entry', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-package-'))

  await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'other', version: '1.0.0' }))
  assert.equal(await inspectDshPackage(root), null)

  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({ name: '@deepseek-ai/dsh', version: '1.0.0', bin: { dsh: 'bin/missing.js' } }),
  )
  assert.equal(await inspectDshPackage(root), null)

  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({ name: '@deepseek-ai/dsh', version: 'not-a-version', bin: 'bin/dsh.js' }),
  )
  assert.equal(await inspectDshPackage(root), null)
})

test('rejects installing a harness version on a Node that misses its engines range', skipOnWindows, async () => {
  const runtime = await createFakeRuntime()

  await assert.rejects(
    updateGlobalDsh({
      nodeEnvironment: runtime.nodeEnvironment,
      version: '1.2.3',
      platform: 'linux',
      env: runtime.env,
      requiredRange: '^24.22.3 || >=26.13.1',
    }),
    /不满足 DeepSeek Harness 要求的 \^24\.22\.3/,
  )

  // 预检必须在调用 npm 之前失败。
  await assert.rejects(readFile(runtime.logPath, 'utf8'), /ENOENT/)
})
