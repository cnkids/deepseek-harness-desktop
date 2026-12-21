import assert from 'node:assert/strict'
import test from 'node:test'
import {
  fetchNodeIndex,
  parseNodeIndex,
  parseSha256Sums,
  resolveDynamicNodeArtifact,
  selectNodeRelease,
} from '../src/node-runtime.mjs'

const INDEX = [
  { version: 'v24.15.0', lts: 'Krypton' },
  { version: 'v24.24.0', lts: 'Krypton' },
  { version: 'v26.13.1', lts: false },
  { version: 'v26.15.1', lts: false },
  { version: 'v27.0.0-alpha.0.4.0', lts: false },
  { version: 'not-a-version', lts: false },
]

test('parses the Node release index and drops malformed or prerelease rows', () => {
  const rows = parseNodeIndex(INDEX)
  assert.deepEqual(rows, [
    { version: '24.15.0', lts: true },
    { version: '24.24.0', lts: true },
    { version: '26.13.1', lts: false },
    { version: '26.15.1', lts: false },
  ])
  assert.throws(() => parseNodeIndex({}), /索引格式无效/)
})

test('prefers the newest LTS release that satisfies the requirement', () => {
  assert.equal(
    selectNodeRelease(INDEX, '^24.22.3 || >=26.13.1')?.version,
    '24.24.0',
  )
})

test('falls back to the newest non-LTS release when no LTS satisfies', () => {
  assert.equal(selectNodeRelease(INDEX, '^26.13.1')?.version, '26.15.1')
  assert.equal(selectNodeRelease(INDEX, '>=99.0.0'), null)
})

test('parses SHASUMS256.txt entries and ignores malformed lines', () => {
  const sums = parseSha256Sums(
    [
      `${'a'.repeat(64)}  node-v24.24.0-darwin-arm64.tar.gz`,
      'not-a-hash  node-v24.24.0-linux-x64.tar.gz',
      'garbage',
    ].join('\r\n'),
  )
  assert.equal(sums.get('node-v24.24.0-darwin-arm64.tar.gz'), 'a'.repeat(64))
  assert.equal(sums.has('node-v24.24.0-linux-x64.tar.gz'), false)
})

test('reads the version index from the mirror when the official source fails', async () => {
  const visited = []
  const fetchImpl = async (url) => {
    visited.push(url)
    if (url.startsWith('https://nodejs.org')) throw new Error('ENOTFOUND')
    return Response.json(INDEX)
  }
  const rows = await fetchNodeIndex({ fetchImpl, env: {} })
  assert.equal(rows.some((row) => row.version === '24.24.0'), true)
  assert.equal(visited.length, 2)
  assert.match(visited[1], /^https:\/\/cdn\.npmmirror\.com\/binaries\/node\/index\.json$/)
})

test('resolves a dynamic Node artifact with SHA-256 from SHASUMS256.txt', async () => {
  const versioned = 'https://cdn.npmmirror.com/binaries/node/v24.24.0'
  const file = 'node-v24.24.0-darwin-arm64.tar.gz'
  const hash = 'b'.repeat(64)
  const fetchImpl = async (url) => {
    if (url.endsWith('/index.json')) return Response.json(INDEX)
    if (url.endsWith('/SHASUMS256.txt')) {
      if (!url.startsWith(versioned)) return new Response('nope', { status: 503 })
      return new Response(`${hash}  ${file}\n`)
    }
    throw new Error(`unexpected ${url}`)
  }

  const result = await resolveDynamicNodeArtifact({
    fetchImpl,
    env: {},
    platform: 'darwin',
    arch: 'arm64',
    requiredRange: '^24.22.3 || >=26.13.1',
  })

  assert.deepEqual(result, {
    artifact: { file, archive: 'tar.gz', version: '24.24.0', sha256: hash },
    baseUrl: versioned,
  })
})

test('reports a clear error when the index has no satisfying Node release', async () => {
  const fetchImpl = async (url) => {
    if (url.endsWith('/index.json')) return Response.json(INDEX)
    throw new Error('unexpected')
  }
  await assert.rejects(
    resolveDynamicNodeArtifact({
      fetchImpl,
      env: {},
      platform: 'darwin',
      arch: 'arm64',
      requiredRange: '>=99.0.0',
    }),
    /没有满足/,
  )
})

test('builds the official Windows archive name for dynamic releases', async () => {
  const { nodeArtifactFor } = await import('../src/node-runtime.mjs')
  assert.deepEqual(nodeArtifactFor('24.24.0', 'win32', 'x64'), {
    file: 'node-v24.24.0-win-x64.zip',
    archive: 'zip',
  })
  assert.deepEqual(nodeArtifactFor('24.24.0', 'darwin', 'arm64'), {
    file: 'node-v24.24.0-darwin-arm64.tar.gz',
    archive: 'tar.gz',
  })
})

test('reads the version index from the faster mirror while the official source is slow', async () => {
  const fetchImpl = async (url) => {
    if (url.startsWith('https://nodejs.org')) {
      await new Promise((resolve) => setTimeout(resolve, 80))
    }
    return Response.json(INDEX)
  }
  const rows = await fetchNodeIndex({ fetchImpl, env: {} })
  assert.equal(rows.some((row) => row.version === '24.24.0'), true)
})
